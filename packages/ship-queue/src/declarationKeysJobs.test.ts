// oxlint-disable effecttsgo/node-builtin-import -- Declaration keys the legacy queue ran, run in real jobs over temporary git repositories: unknown keys, preconditions, resolvers, pre-cleanup, cleanup words, the failure summary, and the CI run judge.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { declarationKeyProblems, declaredKeys } from "./declarationKeys.ts";
import { readJob, readLog, updateJob } from "./jobStore.ts";
import { isMarkerLine, SHIP_QUEUE_STAGE_MARKERS } from "./markers.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { runPassSubcommand } from "./passCli.ts";
import { passContext } from "./passTree.ts";
import { parseShipDeclaration } from "./declaration.ts";
import type { RemoteCommandRunner } from "./sshExec.ts";
import { fixtureCleanups, makeFixture, sh } from "./testing/shipStepsFixture.ts";
import type { ProcessRunner, ShipQueueDeps } from "./types.ts";
import { runJob } from "./worker.ts";

afterEach(() => {
  for (const cleanup of fixtureCleanups.splice(0)) cleanup();
});

type Fixture = ReturnType<typeof makeFixture>;

/** Commits FILES (scripts executable) to the base and pushes it. */
function addToMain(fx: Fixture, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    const path = NodePath.join(fx.primary, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, text, { mode: file.endsWith(".sh") ? 0o755 : 0o644 });
  }
  sh(fx.primary, ["add", "-A"]);
  sh(fx.primary, ["commit", "-q", "-m", `base adds ${Object.keys(files).join(" ")}`]);
  sh(fx.primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
}

describe("declaration keys", () => {
  it("knows every key the legacy queue read, warns on retired ones, and refuses the rest", () => {
    const keys = declaredKeys(
      "base_ref=origin/main\nship_idle=x.sh\nship_disposable=dist/\nship_bogus=1\nshared_db_run=pnpm test\n",
    );
    expect(keys.map((k) => [k.key, k.status])).toEqual([
      ["base_ref", "handled"],
      ["ship_idle", "handled"],
      ["ship_disposable", "retired"],
      ["ship_bogus", "unknown"],
    ]);
    expect(declarationKeyProblems("ship_cleanup=worktree branch remote-verified\n")).toEqual([]);
    expect(declarationKeyProblems("ship_cleanup=remote-verifed\nship_bogus=1\n")).toEqual([
      "unknown ship_cleanup word 'remote-verifed'",
      "unknown declaration key ship_bogus",
    ]);
  });

  it("fails a job whose base declares a key no phase runs, before any step", async () => {
    const fx = makeFixture({ declaration: "ship_deploy_target=prod\n" });
    const id = await fx.submit(
      fx.worktree("feat/149-unknown", { "u.txt": "u\n" }),
      "feat/149-unknown",
    );
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({
      state: "failed",
      reason: "declaration unknown declaration key ship_deploy_target",
    });
    expect(fx.ciRuns()).toBe(0);
  });
});

describe("landing keys", () => {
  it("waits while a precondition fails and lands once it holds", async () => {
    const fx = makeFixture({ declaration: "ship_precondition=scripts/ship/lease.sh\n" });
    addToMain(fx, {
      "scripts/ship/lease.sh": '#!/usr/bin/env bash\n[ -f "$SHIP_QUEUE_STATE/lease-free" ]\n',
    });
    const id = await fx.submit(fx.worktree("feat/149-pre", { "p.txt": "p\n" }), "feat/149-pre");

    expect(await runJob(fx.deps, id)).toBe("blocked");
    expect(readLog(fx.root, id)).toContain(
      "a precondition does not hold (scripts/ship/lease.sh (exit 1)); waiting",
    );
    expect(fx.merged).toEqual([]);

    NodeFS.writeFileSync(fx.stateFile("lease-free"), "");
    updateJob(fx.root, id, { retry_after: undefined });
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({ state: "done" });
    expect(readJob(fx.root, id)?.precondition_since).toBeUndefined();
  });

  it("fails a landing whose precondition does not hold within ship_precondition_wait_s", async () => {
    const fx = makeFixture({
      declaration: "ship_precondition=scripts/ship/lease.sh\nship_precondition_wait_s=0\n",
    });
    addToMain(fx, { "scripts/ship/lease.sh": "#!/usr/bin/env bash\nexit 1\n" });
    const id = await fx.submit(
      fx.worktree("feat/149-prefail", { "q.txt": "q\n" }),
      "feat/149-prefail",
    );
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({ state: "failed", reason: "precondition pr=1" });
  });

  it("resolves a rebase conflict in a declared path with its ship_resolver step", async () => {
    const fx = makeFixture({
      declaration: "ship_resolver=baseline.json scripts/ship/resolve.sh\n",
    });
    addToMain(fx, {
      "baseline.json": "{}\n",
      "scripts/ship/resolve.sh":
        '#!/usr/bin/env bash\nprintf \'{"resolved":"%s"}\\n\' "$2" > "$1/$4"\n',
    });
    const wt = fx.worktree("feat/149-resolve", { "baseline.json": '{"branch":1}\n' });
    addToMain(fx, { "baseline.json": '{"main":1}\n' });
    const id = await fx.submit(wt, "feat/149-resolve");

    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)?.state).toBe("done");
    sh(fx.primary, ["fetch", "-q", "origin"]);
    expect(sh(fx.primary, ["show", "origin/main:baseline.json"])).toBe(
      '{"resolved":"feat/149-resolve"}',
    );
  });

  it("refuses a rebase conflict outside the declared resolvers", async () => {
    const fx = makeFixture({
      declaration: "ship_resolver=baseline.json scripts/ship/resolve.sh\n",
    });
    addToMain(fx, {
      "other.txt": "a\n",
      "scripts/ship/resolve.sh": "#!/usr/bin/env bash\nexit 0\n",
    });
    const wt = fx.worktree("feat/149-outside", { "other.txt": "branch\n" });
    addToMain(fx, { "other.txt": "main\n" });
    const id = await fx.submit(wt, "feat/149-outside");
    expect(await runJob(fx.deps, id)).toBe("ended");
    const job = readJob(fx.root, id)!;
    expect(job.state).toBe("failed");
    expect(job.reason).toBe("rebase_conflict files=other.txt");
    expect(readLog(fx.root, id)).toContain("conflict outside the declared resolvers: other.txt");
  });
});

describe("after-merge keys", () => {
  it("runs ship_pre_cleanup with the worktree, its marker lines as markers, before the cleanup", async () => {
    const fx = makeFixture({ declaration: "ship_pre_cleanup=scripts/ship/orphans.sh\n" });
    addToMain(fx, {
      "scripts/ship/orphans.sh":
        '#!/usr/bin/env bash\n[ -d "$1" ] || exit 4\necho "looking in $1"\necho "KILLED_ORPHAN pid=4242 cmd=dev-server"\necho "LEFT_RUNNING pid=7 cmd=db"\n',
    });
    const wt = fx.worktree("feat/149-orphans", { "o.txt": "o\n" });
    const id = await fx.submit(wt, "feat/149-orphans");
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({ state: "done", pre_cleanup_done: true });
    const markers = fx.markers(id);
    expect(markers).toContain("KILLED_ORPHAN pid=4242 cmd=dev-server");
    expect(markers).toContain("LEFT_RUNNING pid=7 cmd=db");
    expect(readLog(fx.root, id)).toContain(`looking in ${wt}`);
    expect(markers.findIndex((l) => l.startsWith("KILLED_ORPHAN"))).toBeLessThan(
      markers.findIndex((l) => l.startsWith("CLEANED")),
    );
  });

  it("fails a merged job whose ship_pre_cleanup fails", async () => {
    const fx = makeFixture({ declaration: "ship_pre_cleanup=scripts/ship/orphans.sh\n" });
    addToMain(fx, { "scripts/ship/orphans.sh": "#!/usr/bin/env bash\nexit 3\n" });
    const id = await fx.submit(
      fx.worktree("feat/149-orphfail", { "o.txt": "o\n" }),
      "feat/149-orphfail",
    );
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({
      state: "failed",
      reason: "pre_cleanup_failed pr=1 (merged)",
    });
  });

  /** A remote that refuses every branch deletion, as a protected branch or a hook would. */
  function refuseDeletes(fx: Fixture): void {
    const hook = NodePath.join(
      fx.tmp,
      "remotes",
      "acme-fixture",
      "sample-repo.git",
      "hooks",
      "pre-receive",
    );
    NodeFS.writeFileSync(
      hook,
      '#!/usr/bin/env bash\nwhile read -r old new ref; do [ "$new" != 0000000000000000000000000000000000000000 ] || { echo "deletes refused"; exit 1; }; done\n',
      { mode: 0o755 },
    );
  }

  it("with remote-verified, keeps local worktree and ends done with REMOTE_BRANCH_LEFT when the remote branch stays", async () => {
    const fx = makeFixture({ declaration: "ship_cleanup=worktree branch remote-verified\n" });
    refuseDeletes(fx);
    const wt = fx.worktree("feat/149-verified", { "v.txt": "v\n" });
    const id = await fx.submit(wt, "feat/149-verified");
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({ state: "done" });
    expect(fx.markers(id)).toContain("REMOTE_BRANCH_LEFT pr=1 (merged)");
    expect(isMarkerLine("REMOTE_BRANCH_LEFT pr=1 (merged)")).toBe(true);
    expect(
      SHIP_QUEUE_STAGE_MARKERS.some((p) => "REMOTE_BRANCH_LEFT pr=1 (merged)".startsWith(p)),
    ).toBe(false);
    expect(NodeFS.existsSync(wt)).toBe(true);
    expect(fx.markers(id).some((l) => l.startsWith("CLEANED"))).toBe(false);
  });

  it("with remote-verified, refuses to report deletion or remove local state when ls-remote fails and still finishes done", async () => {
    const fx = makeFixture({ declaration: "ship_cleanup=worktree branch remote-verified\n" });
    const wt = fx.worktree("feat/149-unverified-err", { "v.txt": "v\n" });
    let failRemoteProbe = false;
    const deps: ShipQueueDeps = {
      ...fx.deps,
      forge: {
        ...fx.deps.forge,
        mergePullRequest: async (input) => {
          const res = await fx.deps.forge.mergePullRequest(input);
          failRemoteProbe = true;
          return res;
        },
      },
      run: (input) => {
        if (
          failRemoteProbe &&
          input.command === "git" &&
          input.args.includes("ls-remote") &&
          input.args.includes("--heads")
        ) {
          return Promise.resolve({
            exitCode: 128,
            stdout: "",
            stderr: "fatal: remote unavailable",
          });
        }
        return fx.deps.run(input);
      },
    };
    const id = await fx.submit(wt, "feat/149-unverified-err", deps);
    expect(await runJob(deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({ state: "done" });
    expect(fx.markers(id)).toContain("REMOTE_BRANCH_LEFT pr=1 (merged)");
    expect(isMarkerLine("REMOTE_BRANCH_LEFT pr=1 (merged)")).toBe(true);
    expect(
      SHIP_QUEUE_STAGE_MARKERS.some((p) => "REMOTE_BRANCH_LEFT pr=1 (merged)".startsWith(p)),
    ).toBe(false);
    expect(NodeFS.existsSync(wt)).toBe(true);
    expect(fx.markers(id).some((l) => l.startsWith("REMOTE_DELETED"))).toBe(false);
    expect(fx.markers(id).some((l) => l.startsWith("CLEANED"))).toBe(false);
    expect(readLog(fx.root, id)).toContain("remote_state=unverified");
  });

  it("keeps the worktree when git status fails or an edit appears before removal", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/149-status-fail", { "w.txt": "w\n" });
    let failStatus = false;
    const deps: ShipQueueDeps = {
      ...fx.deps,
      forge: {
        ...fx.deps.forge,
        mergePullRequest: async (input) => {
          const res = await fx.deps.forge.mergePullRequest(input);
          failStatus = true;
          return res;
        },
      },
      run: (input) => {
        if (
          failStatus &&
          input.command === "git" &&
          input.cwd === wt &&
          input.args.includes("status")
        ) {
          return Promise.resolve({ exitCode: 128, stdout: "", stderr: "fatal: index locked" });
        }
        return fx.deps.run(input);
      },
    };
    const id = await fx.submit(wt, "feat/149-status-fail", deps);
    expect(await runJob(deps, id)).toBe("ended");
    expect(readJob(fx.root, id)?.state).toBe("done");
    expect(NodeFS.existsSync(wt)).toBe(true);
    expect(fx.markers(id).some((l) => l.startsWith("LEFT_DIRTY"))).toBe(true);
  });

  it("keeps a remote branch advanced after merge instead of deleting it", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/149-remote-moved", { "m.txt": "m\n" });
    let movedTip = "";
    const deps: ShipQueueDeps = {
      ...fx.deps,
      forge: {
        ...fx.deps.forge,
        mergePullRequest: async (input) => {
          const res = await fx.deps.forge.mergePullRequest(input);
          // Another contributor pushes a new commit onto the branch right after merge.
          const oldTip = sh(fx.primary, ["rev-parse", "refs/heads/feat/149-remote-moved"]);
          movedTip = sh(fx.primary, [
            "commit-tree",
            "-p",
            oldTip,
            "-m",
            "new work on branch",
            `${oldTip}^{tree}`,
          ]);
          sh(fx.primary, ["push", "-q", "origin", `${movedTip}:refs/heads/feat/149-remote-moved`]);
          return res;
        },
      },
    };
    const id = await fx.submit(wt, "feat/149-remote-moved", deps);
    expect(await runJob(deps, id)).toBe("ended");
    expect(readJob(fx.root, id)?.state).toBe("done");
    expect(fx.markers(id).some((l) => l.startsWith("REMOTE_DELETED"))).toBe(false);
    expect(fx.markers(id).find((l) => l.startsWith("CLEANED"))).toContain(
      "remote_state=kept-ahead",
    );
    const remoteOut = sh(fx.primary, ["ls-remote", "--heads", "origin", "feat/149-remote-moved"]);
    expect(remoteOut).toContain(movedTip);
  });

  it("runs a branch-added ship_pre_cleanup declared on the pushed head", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/149-branch-preclean", {
      "scripts/ship/orphans.sh":
        '#!/usr/bin/env bash\necho "KILLED_ORPHAN pid=99 cmd=branch-preclean"\n',
    });
    NodeFS.chmodSync(NodePath.join(wt, "scripts/ship/orphans.sh"), 0o755);
    const conf = NodeFS.readFileSync(NodePath.join(wt, ".tree-guard.conf"), "utf8");
    NodeFS.writeFileSync(
      NodePath.join(wt, ".tree-guard.conf"),
      `${conf}ship_pre_cleanup=scripts/ship/orphans.sh\n`,
    );
    sh(wt, ["add", "-A"]);
    sh(wt, ["commit", "-q", "-m", "add ship_pre_cleanup on branch"]);
    const id = await fx.submit(wt, "feat/149-branch-preclean");
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({ state: "done", pre_cleanup_done: true });
    expect(fx.markers(id)).toContain("KILLED_ORPHAN pid=99 cmd=branch-preclean");
  });

  it("without remote-verified, cleans worktree and reports remote_state=left while still finishing done", async () => {
    const fx = makeFixture();
    refuseDeletes(fx);
    const wt = fx.worktree("feat/149-unverified", { "w.txt": "w\n" });
    const id = await fx.submit(wt, "feat/149-unverified");
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({ state: "done" });
    expect(fx.markers(id)).toContain("REMOTE_BRANCH_LEFT pr=1 (merged)");
    expect(NodeFS.existsSync(wt)).toBe(false);
    expect(fx.markers(id).find((l) => l.startsWith("CLEANED"))).toContain("remote_state=left");
  });
});

describe("branch-added CI secrets and Doppler pairs", () => {
  it("refuses branch-added ship_ci_secret and ship_ci_doppler not declared on base", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/149-branch-doppler", { "a.txt": "a\n" });
    const conf = NodeFS.readFileSync(NodePath.join(wt, ".tree-guard.conf"), "utf8");
    NodeFS.writeFileSync(
      NodePath.join(wt, ".tree-guard.conf"),
      `${conf}ship_ci_secret=DOPPLER_TOKEN\nship_ci_secret=FLY_API_TOKEN\nship_ci_doppler=other/prod\n`,
    );
    sh(wt, ["commit", "-q", "-am", "branch asks for doppler"]);
    const dopplerCalls: string[] = [];
    const deps: ShipQueueDeps = {
      ...fx.deps,
      run: (input) => {
        if (input.command === "doppler") {
          dopplerCalls.push(input.args.join(" "));
          return Promise.resolve({ exitCode: 0, stdout: "dp.pt.shouldNotBeUsed\n", stderr: "" });
        }
        return fx.deps.run(input);
      },
    };
    const id = await fx.submit(wt, "feat/149-branch-doppler", deps);
    expect(await runJob(deps, id)).toBe("ended");
    expect(dopplerCalls).toEqual([]);
    const log = readLog(fx.root, id);
    expect(log).toContain(
      "refusing branch-added ship_ci_secret DOPPLER_TOKEN (not declared on base)",
    );
    expect(log).toContain(
      "refusing branch-added ship_ci_secret FLY_API_TOKEN (not declared on base)",
    );
    expect(log).toContain(
      "refusing branch-added ship_ci_doppler other/prod (not declared on base)",
    );
  });
});

describe("a PR that changes its step scripts", () => {
  const decl = "ship_step_tree=scripts/lib\nship_ci=scripts/ship/ci.sh\n";
  const ci = '#!/usr/bin/env bash\nbash "$SHIP_QUEUE_BASE_TREE/scripts/lib/run.sh"\n';
  const baseRun = '#!/usr/bin/env bash\n[ ! -f broken ] || exit 5\necho "ran suite-a"\n';

  it("runs the branch's own step scripts, which run the new suite", async () => {
    const fx = makeFixture({ declaration: decl });
    addToMain(fx, { "scripts/ship/ci.sh": ci, "scripts/lib/run.sh": baseRun });
    const wt = fx.worktree("feat/149-suite", { "b.txt": "b\n" });
    NodeFS.writeFileSync(
      NodePath.join(wt, "scripts/lib/run.sh"),
      `${baseRun}echo "ran suite-b"\n[ ! -f suite-b-fails ] || exit 4\n`,
    );
    sh(wt, ["commit", "-q", "-am", "add suite-b"]);
    const id = await fx.submit(wt, "feat/149-suite");
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)?.state).toBe("done");
    expect(readJob(fx.root, id)?.steps?.map((s) => s.name)).toEqual([
      "ship_body_check",
      "ship_install",
      "ship_ci",
    ]);
    const output = NodeFS.readFileSync(NodePath.join(fx.root, "jobs", id, "ci-output.txt"), "utf8");
    expect(output).toContain("ran suite-a");
    expect(output).toContain("ran suite-b");
  });

  it("fails the job when the new suite of the branch's steps fails", async () => {
    const fx = makeFixture({ declaration: decl });
    addToMain(fx, { "scripts/ship/ci.sh": ci, "scripts/lib/run.sh": baseRun });
    const wt = fx.worktree("feat/149-suitefail", { "suite-b-fails": "1\n" });
    NodeFS.writeFileSync(
      NodePath.join(wt, "scripts/lib/run.sh"),
      `${baseRun}echo "ran suite-b"\n[ ! -f suite-b-fails ] || exit 4\n`,
    );
    sh(wt, ["commit", "-q", "-am", "add a failing suite-b"]);
    const id = await fx.submit(wt, "feat/149-suitefail");
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({
      state: "failed",
      reason: "ci step=ship_ci exit=4",
    });
  });

  it("judges the branch CI run once the base adopted the CI rules", async () => {
    const fx = makeFixture({ declaration: decl });
    addToMain(fx, {
      "scripts/ship/ci.sh": ci,
      "scripts/lib/run.sh": baseRun,
      "playbook.json": '{"ci":{"parallel":2}}\n',
    });
    const wt = fx.worktree("feat/149-judgeboth", { "b.txt": "b\n" });
    NodeFS.writeFileSync(NodePath.join(wt, "scripts/lib/run.sh"), `${baseRun}echo "ran suite-b"\n`);
    sh(wt, ["commit", "-q", "-am", "add suite-b"]);
    const id = await fx.submit(wt, "feat/149-judgeboth");
    expect(await runJob(fx.deps, id)).toBe("ended");
    const job = readJob(fx.root, id)!;
    expect(job.state).toBe("failed");
    expect(job.reason).toMatch(/^ci_un(selected|measured)$/);
    expect(readLog(fx.root, id)).toContain("ci-run: judging ship_ci");
    const output = NodeFS.readFileSync(NodePath.join(fx.root, "jobs", id, "ci-output.txt"), "utf8");
    expect(output).toMatch(/^ {2}\+ *\d+\.\d{3} \| ran suite-a/m);
    expect(output).toMatch(/^ {2}\+ *\d+\.\d{3} \| ran suite-b/m);
  });

  it("runs the branch's own steps when it renames a declared step path", async () => {
    const fx = makeFixture({ declaration: decl });
    addToMain(fx, { "scripts/ship/ci.sh": ci, "scripts/lib/run.sh": baseRun });
    const wt = fx.worktree("feat/149-rename", { "b.txt": "b\n" });
    sh(wt, ["mv", "scripts/lib", "scripts/lib2"]);
    NodeFS.writeFileSync(
      NodePath.join(wt, "scripts/lib2/run.sh"),
      '#!/usr/bin/env bash\necho "ran from lib2"\n',
    );
    NodeFS.writeFileSync(
      NodePath.join(wt, "scripts/ship/ci.sh"),
      '#!/usr/bin/env bash\nbash "$SHIP_QUEUE_BASE_TREE/scripts/lib2/run.sh"\n',
    );
    const conf = NodeFS.readFileSync(NodePath.join(wt, ".tree-guard.conf"), "utf8");
    NodeFS.writeFileSync(
      NodePath.join(wt, ".tree-guard.conf"),
      conf.replace("ship_step_tree=scripts/lib\n", "ship_step_tree=scripts/lib2\n"),
    );
    sh(wt, ["add", "-A"]);
    sh(wt, ["commit", "-q", "-m", "rename the step tree"]);
    const id = await fx.submit(wt, "feat/149-rename");
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)?.state).toBe("done");
    const output = NodeFS.readFileSync(NodePath.join(fx.root, "jobs", id, "ci-output.txt"), "utf8");
    expect(output).toContain("ran from lib2");
  });

  it("runs the branch's own step tree on a remote CI host too", async () => {
    const fx = makeFixture({ declaration: decl });
    addToMain(fx, { "scripts/ship/ci.sh": ci, "scripts/lib/run.sh": baseRun });
    const home = NodePath.join(fx.tmp, "ci-home");
    const hostClone = NodePath.join(home, "Dev", "sample-repo");
    NodeFS.mkdirSync(NodePath.dirname(hostClone), { recursive: true });
    sh(fx.tmp, [
      "clone",
      "-q",
      NodePath.join(fx.tmp, "remotes", "acme-fixture", "sample-repo.git"),
      hostClone,
    ]);
    // The CI host is this machine under its own HOME, as the remote CI test in shipSteps.test.ts.
    const runRemote: RemoteCommandRunner = (_alias, script, options = {}) =>
      nodeProcessRunner({
        command: "bash",
        args: ["-c", script],
        cwd: home,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        replaceEnv: true,
        stdin: options.stdin,
      });
    const run: ProcessRunner = (input) =>
      nodeProcessRunner({
        ...input,
        args: input.args.map((a) => a.replace(/^ssh:\/\/ci-1(?=\/)/, "")),
      });
    const deps: ShipQueueDeps = {
      ...fx.deps,
      run,
      runRemote,
      ciPlacer: async () => ({
        kind: "remote",
        host: { name: "ci-1", ssh: "ci-1", role: "ci", data_root: NodePath.join(home, "data") },
        note: "ci host ci-1: room",
      }),
    };
    const wt = fx.worktree("feat/149-remote2", { "b.txt": "b\n" });
    NodeFS.writeFileSync(NodePath.join(wt, "scripts/lib/run.sh"), `${baseRun}echo "ran suite-b"\n`);
    sh(wt, ["commit", "-q", "-am", "add suite-b"]);
    const id = await fx.submit(wt, "feat/149-remote2", deps);
    expect(await runJob(deps, id)).toBe("ended");
    const job = readJob(fx.root, id)!;
    expect(job.state).toBe("done");
    expect(job.steps?.map((s) => [s.name, s.host])).toEqual([
      ["ship_body_check", "local"],
      ["ship_install", "ci-1"],
      ["ship_ci", "ci-1"],
    ]);
    const output = NodeFS.readFileSync(NodePath.join(fx.root, "jobs", id, "ci-output.txt"), "utf8");
    expect(output).toContain("ran suite-b");
  });

  it("runs once when the step tree is unchanged", async () => {
    const fx = makeFixture({ declaration: decl });
    addToMain(fx, { "scripts/ship/ci.sh": ci, "scripts/lib/run.sh": baseRun });
    const id = await fx.submit(fx.worktree("feat/149-same", { "s.txt": "s\n" }), "feat/149-same");
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)?.state).toBe("done");
    expect(readJob(fx.root, id)?.steps?.map((s) => s.name)).toEqual([
      "ship_body_check",
      "ship_install",
      "ship_ci",
    ]);
  });

  it("refuses local fallback when remote fails and the local host does not qualify", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/149-unqualified-local", { "u.txt": "u\n" });
    const deps: ShipQueueDeps = {
      ...fx.deps,
      runRemote: async () => ({ exitCode: 255, stdout: "", stderr: "ssh: connection refused" }),
      ciPlacer: async ({ decl: d }) =>
        d.ciLocalOnly
          ? { kind: "fail", reason: "ci_host_missing_arch host=local need=arm64" }
          : {
              kind: "remote",
              host: { name: "ci-arm", ssh: "ci-arm", role: "ci", data_root: "/srv/ci" },
              note: "ci host ci-arm: room",
            },
    };
    const id = await fx.submit(wt, "feat/149-unqualified-local", deps);
    expect(await runJob(deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({
      state: "failed",
      reason: "ci_host_missing_arch host=local need=arm64",
    });
    expect(fx.ciRuns()).toBe(0);
    expect(readLog(fx.root, id)).toContain("local fallback refused");
  });

  it("throttles local fallback wait via ci_wait and uses local dataRoot when local qualifies", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/149-fallback-wait", { "u.txt": "u\n" });
    let localMode: "wait" | "local" = "wait";
    const localData = NodePath.join(fx.tmp, "local-data-root");
    NodeFS.mkdirSync(localData, { recursive: true });
    const deps: ShipQueueDeps = {
      ...fx.deps,
      runRemote: async () => ({ exitCode: 255, stdout: "", stderr: "ssh: down" }),
      ciPlacer: async ({ decl: d }) => {
        if (!d.ciLocalOnly) {
          return {
            kind: "remote",
            host: { name: "ci-1", ssh: "ci-1", role: "ci", data_root: "/srv/ci" },
            note: "ci host ci-1: room",
          };
        }
        return localMode === "wait"
          ? { kind: "wait", reason: "ci_host_on_battery hosts=local" }
          : { kind: "local", host: "local", dataRoot: localData, note: "local ok" };
      },
    };
    const id = await fx.submit(wt, "feat/149-fallback-wait", deps);
    expect(await runJob(deps, id)).toBe("blocked");
    const waiting = readJob(fx.root, id);
    expect(waiting?.ci_wait?.reason).toBe("ci_host_on_battery hosts=local");
    expect(waiting?.ci_wait?.since).toBeTruthy();

    // Clear throttle timestamp and switch local fallback to qualified with a custom dataRoot.
    localMode = "local";
    updateJob(fx.root, id, {
      ci_wait: { ...waiting!.ci_wait!, at: "2020-01-01T00:00:00.000Z" },
    });
    expect(await runJob(deps, id)).toBe("ended");
    expect(readJob(fx.root, id)?.state).toBe("done");
    expect(fx.ciRuns()).toBe(1);
  });
});

describe("pass records in a job", () => {
  it("never lets the install's completion word attest a merge gate that gave none", async () => {
    const fx = makeFixture({
      declaration:
        "ship_install=scripts/ship/install.sh\nship_merge_gate=scripts/ship/gate.sh\nship_pass_record=merge\n",
    });
    addToMain(fx, {
      "scripts/ship/install.sh": "#!/usr/bin/env bash\necho 'pass-record: complete'\n",
      "scripts/ship/gate.sh": "#!/usr/bin/env bash\necho gate ran\n",
    });
    const id = await fx.submit(
      fx.worktree("feat/149-attest", { "a.txt": "a\n" }),
      "feat/149-attest",
    );
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)?.state).toBe("done");
    expect(readLog(fx.root, id)).toContain(
      "pass-record merge: not recorded (the step did not say 'pass-record: complete')",
    );
  });

  it("does not reuse a base-step pass when the branch modifies its CI script, and never SSHes out", async () => {
    const fx = makeFixture({
      declaration: "ship_ci=scripts/ship/ci.sh\nship_pass_record=ci\n",
    });
    addToMain(fx, {
      "scripts/ship/ci.sh":
        "#!/usr/bin/env bash\necho 'base-ci-ok'\necho 'pass-record: complete'\n",
    });
    const dataRoot = NodePath.join(fx.tmp, "data");
    NodeFS.mkdirSync(dataRoot, { recursive: true });
    const manifest = NodePath.join(fx.tmp, "ci-hosts.json");
    NodeFS.writeFileSync(
      manifest,
      JSON.stringify({
        schema: 1,
        hosts: [{ name: NodeOS.hostname(), ssh: null, role: "ci", data_root: dataRoot }],
        toolchain: {
          git: { version: "*", probe: "git --version", install: null, base: true },
        },
      }),
    );
    const wt = fx.worktree("feat/149-step-pass", { "a.txt": "a\n" });
    NodeFS.writeFileSync(
      NodePath.join(wt, "scripts/ship/ci.sh"),
      "#!/usr/bin/env bash\necho 'branch-ci-ran'\nexit 4\n",
      { mode: 0o755 },
    );
    sh(wt, ["commit", "-q", "-am", "branch changes CI script"]);

    const bodyFile = NodePath.join(fx.tmp, "body.md");
    NodeFS.writeFileSync(bodyFile, "Closes #98\n");
    const prevManifest = process.env.SHIP_QUEUE_CI_HOSTS;
    const prevGuardTest = process.env.HOST_GUARDS_TEST;
    process.env.SHIP_QUEUE_CI_HOSTS = manifest;
    process.env.HOST_GUARDS_TEST = "1";
    const sshCalls: string[] = [];
    const deps: ShipQueueDeps = {
      ...fx.deps,
      run: (input) => {
        if (input.command === "ssh") sshCalls.push(input.args.join(" "));
        return fx.deps.run(input);
      },
    };
    try {
      const passOut: string[] = [];
      const passExit = await runPassSubcommand(
        fx.root,
        ["run", "ci", wt, bodyFile],
        {
          stdout: (t) => passOut.push(t),
          stderr: (t) => passOut.push(t),
          env: {
            ...process.env,
            HOST_GUARDS_TEST: "1",
            SHIP_QUEUE_CI_HOSTS: manifest,
            SHIP_QUEUE_REMOTE_WORKERS: "none",
          },
          cwd: wt,
        },
        deps,
      );
      expect(passExit).toBe(0);
      expect(passOut.join("")).toContain("base-ci-ok");

      const id = await fx.submit(wt, "feat/149-step-pass", deps);
      expect(await runJob(deps, id)).toBe("ended");
      expect(sshCalls).toEqual([]);
      expect(readJob(fx.root, id)).toMatchObject({
        state: "failed",
        reason: "ci step=ship_ci exit=4",
      });
      const ciOut = NodeFS.readFileSync(
        NodePath.join(fx.root, "jobs", id, "ci-output.txt"),
        "utf8",
      );
      expect(ciOut).toContain("branch-ci-ran");
    } finally {
      if (prevManifest === undefined) delete process.env.SHIP_QUEUE_CI_HOSTS;
      else process.env.SHIP_QUEUE_CI_HOSTS = prevManifest;
      if (prevGuardTest === undefined) delete process.env.HOST_GUARDS_TEST;
      else process.env.HOST_GUARDS_TEST = prevGuardTest;
    }
  });

  it("binds CI passContext to baseSha so different bases do not share a CI pass key", async () => {
    const fx = makeFixture();
    const head = sh(fx.primary, ["rev-parse", "HEAD"]);
    const conf = NodeFS.readFileSync(NodePath.join(fx.primary, ".tree-guard.conf"), "utf8");
    const decl = parseShipDeclaration(conf, "", ".tree-guard.conf");
    const g = { run: nodeProcessRunner, env: process.env };
    const ctx1 = await passContext(g, {
      primary: fx.primary,
      stepsSha: head,
      baseSha: "1".repeat(40),
      decl,
      stage: "ci",
    });
    const ctx2 = await passContext(g, {
      primary: fx.primary,
      stepsSha: head,
      baseSha: "2".repeat(40),
      decl,
      stage: "ci",
    });
    expect(ctx1).toBeTruthy();
    expect(ctx2).toBeTruthy();
    expect(ctx1).not.toBe(ctx2);
  });
});

describe("CI failure and judge keys", () => {
  it("names the failing stage from the repo's ship_push_summary step", async () => {
    const fx = makeFixture({ declaration: "ship_push_summary=scripts/ship/summary.sh\n" });
    addToMain(fx, {
      "scripts/ship/summary.sh":
        '#!/usr/bin/env bash\ngrep -q "1 test failed" "$1" && echo "unit tests"\n',
    });
    const id = await fx.submit(
      fx.worktree("feat/149-summary", { "ci-fail": "1\n" }),
      "feat/149-summary",
    );
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({
      state: "failed",
      reason: "ci step=ship_ci exit=3 stage=unit tests",
    });
  });

  it("judges a stamped CI run by the change's own ci block once the base adopted it", async () => {
    const fx = makeFixture();
    addToMain(fx, { "playbook.json": '{"ci":{"parallel":2}}\n' });
    const id = await fx.submit(fx.worktree("feat/149-judge", { "j.txt": "j\n" }), "feat/149-judge");
    expect(await runJob(fx.deps, id)).toBe("ended");
    const job = readJob(fx.root, id)!;
    expect(job.state).toBe("failed");
    expect(job.reason).toMatch(/^ci_un(selected|measured)$/);
    const output = NodeFS.readFileSync(NodePath.join(fx.root, "jobs", id, "ci-output.txt"), "utf8");
    expect(output).toMatch(/^ {2}\+ *\d+\.\d{3} \| ci: 42 tests passed/m);
    expect(readLog(fx.root, id)).toContain("ci-run FAILED:");
  });

  it("leaves a run unjudged while the base has not adopted the ci block", async () => {
    const fx = makeFixture();
    const id = await fx.submit(
      fx.worktree("feat/149-unjudged", { "k.txt": "k\n" }),
      "feat/149-unjudged",
    );
    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)?.state).toBe("done");
    expect(readLog(fx.root, id)).toContain("ci-run: not judged");
  });
});
