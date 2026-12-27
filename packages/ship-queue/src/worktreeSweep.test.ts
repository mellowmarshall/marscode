// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- The idle sweep over real git clones whose github.com origins are local bare repos, with a fake gh answering pull requests.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createJob, writeRegistration } from "./jobStore.ts";
import { makeSandbox, sandboxCleanups, type Sandbox } from "./testing/repoSandbox.ts";
import { removeCleanWorktree } from "./worktreeInventory.ts";
import { runSweepSubcommand } from "./worktreeSweep.ts";

afterEach(() => {
  for (const cleanup of sandboxCleanups.splice(0)) cleanup();
});

const SLUG = "sample-owner/sample-repo";
/** A fixed instant after every real commit's date: each age the sweep reads is measured from it. */
const NOW_S = 1_900_000_000;
const clock = { now: () => new Date(NOW_S * 1000).toISOString() };
const DECLARED = {
  ".tree-guard.conf":
    "base_ref=origin/main\nship_repo=sample-repo\nship_gh_repo=sample-owner/sample-repo\n",
};

interface Repo {
  readonly sb: Sandbox;
  readonly primary: string;
  /** A worktree on a new branch with one pushed commit; returns its sha. */
  readonly lane: (name: string) => string;
  readonly wt: (name: string) => string;
  readonly sweep: (
    args?: ReadonlyArray<string>,
  ) => Promise<{ code: number; out: string; err: string }>;
  readonly hasBranch: (name: string) => boolean;
  readonly remoteHas: (name: string) => boolean;
}

function declaredRepo(): Repo {
  const sb = makeSandbox();
  const primary = sb.seed(SLUG, DECLARED);
  writeRegistration(sb.root, SLUG, { primary, remoteUrl: `https://github.com/${SLUG}.git` });
  const storage = NodePath.join(sb.tmp, "home", ".local", "lib", "marscode", "storage.json");
  NodeFS.mkdirSync(NodePath.dirname(storage), { recursive: true });
  NodeFS.writeFileSync(storage, JSON.stringify({ owner: "sample-owner" }));
  const wt = (name: string) => NodePath.join(sb.tmp, "lanes", name);
  const lane = (name: string) => {
    sb.git(primary, ["worktree", "add", "-q", "-b", name, wt(name), "origin/main"]);
    NodeFS.writeFileSync(NodePath.join(wt(name), `${name}.txt`), `${name}\n`);
    sb.git(wt(name), ["add", "-A"]);
    sb.git(wt(name), ["commit", "-qm", name]);
    sb.git(wt(name), ["push", "-q", "origin", name]);
    return sb.git(wt(name), ["rev-parse", "HEAD"]);
  };
  const sweep = async (args: ReadonlyArray<string> = []) => {
    const io = sb.io();
    const code = await runSweepSubcommand(
      sb.root,
      args,
      io,
      { run: sb.run, clock },
      {
        exemptRepos: new Set(),
        inUseSources: {
          home: NodePath.join(sb.tmp, "home"),
          runtimeDir: NodePath.join(sb.tmp, "run"),
          procRoot: "/proc",
          nowMs: NOW_S * 1000,
        },
      },
    );
    return { code, out: io.out(), err: io.err() };
  };
  const hasBranch = (name: string) => {
    try {
      sb.git(primary, ["rev-parse", "-q", "--verify", `refs/heads/${name}`]);
      return true;
    } catch {
      return false;
    }
  };
  const remoteHas = (name: string) => {
    try {
      sb.git(NodePath.join(sb.tmp, "remotes", `${SLUG}.git`), [
        "rev-parse",
        "-q",
        "--verify",
        `refs/heads/${name}`,
      ]);
      return true;
    } catch {
      return false;
    }
  };
  return { sb, primary, lane, wt, sweep, hasBranch, remoteHas };
}

describe("ship-queue sweep", () => {
  it("sweeps a merged PR's clean worktree with its branches, and keeps every branch with a reason to stay", async () => {
    const r = declaredRepo();
    const { sb } = r;
    const merged = r.lane("s-merged");
    sb.pr(SLUG, 11, "MERGED", "s-merged", merged);
    // A nested repository an install left in node_modules (ignored) does not keep the worktree.
    NodeFS.mkdirSync(NodePath.join(r.wt("s-merged"), "node_modules/pkg/.git"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(r.wt("s-merged"), "node_modules/pkg/.git/HEAD"),
      "ref: refs/heads/main\n",
    );
    // Someone pushes to the merged PR's branch after the PR's head: the sweep's lease keeps it.
    const moved = r.lane("s-moved");
    sb.pr(SLUG, 19, "MERGED", "s-moved", moved);
    const pushed = sb.git(r.primary, [
      "commit-tree",
      "-p",
      moved,
      "-m",
      "pushed by someone",
      `${moved}^{tree}`,
    ]);
    sb.git(r.primary, ["push", "-q", "origin", `${pushed}:refs/heads/s-moved`]);
    sb.pr(SLUG, 13, "OPEN", "s-open", r.lane("s-open"));
    r.lane("s-none");
    sb.pr(SLUG, 14, "MERGED", "s-extra", r.lane("s-extra"));
    sb.git(r.wt("s-extra"), ["commit", "-q", "--allow-empty", "-m", "after the merge"]);
    sb.pr(SLUG, 15, "MERGED", "s-dirty", r.lane("s-dirty"));
    NodeFS.writeFileSync(NodePath.join(r.wt("s-dirty"), "notes.txt"), "wip\n");
    sb.pr(SLUG, 16, "CLOSED", "s-locked", r.lane("s-locked"));
    sb.git(r.primary, ["worktree", "lock", r.wt("s-locked")]);
    sb.pr(SLUG, 17, "MERGED", "s-used", r.lane("s-used"));
    const records = NodePath.join(sb.tmp, "home", ".local/state/agent-worktrees");
    NodeFS.mkdirSync(records, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(records, "session-1"), `${r.wt("s-used")}\n`);
    // An agent session that worked there within the day before the sweep's now.
    NodeFS.utimesSync(NodePath.join(records, "session-1"), NOW_S - 60, NOW_S - 60);
    const flight = r.lane("s-flight");
    sb.pr(SLUG, 18, "MERGED", "s-flight", flight);
    createJob(
      sb.root,
      {
        repo: SLUG,
        primary: r.primary,
        worktree: r.wt("s-flight"),
        branch: "s-flight",
        base_branch: "main",
        remote: "origin",
        title: "in flight",
        head_sha: flight,
      },
      "Closes #18\n",
      clock,
    );

    const dry = await r.sweep(["--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain(
      `WOULD_SWEEP repo=${SLUG} branch=s-merged pr=#11 state=MERGED worktree=${r.wt("s-merged")}\n`,
    );
    expect(NodeFS.existsSync(r.wt("s-merged"))).toBe(true);
    expect(r.hasBranch("s-merged")).toBe(true);

    const res = await r.sweep();
    expect(res.code).toBe(0);
    expect(res.out).toContain(
      `SWEPT repo=${SLUG} branch=s-merged pr=#11 state=MERGED worktree=${r.wt("s-merged")} remote=deleted\n`,
    );
    expect(NodeFS.existsSync(r.wt("s-merged"))).toBe(false);
    expect(r.hasBranch("s-merged")).toBe(false);
    expect(r.remoteHas("s-merged")).toBe(false);
    expect(res.out).toContain(
      `branch=s-moved pr=#19 state=MERGED worktree=${r.wt("s-moved")} remote=left\n`,
    );
    expect(r.remoteHas("s-moved")).toBe(true);

    expect(NodeFS.existsSync(r.wt("s-open"))).toBe(true);
    expect(NodeFS.existsSync(r.wt("s-none"))).toBe(true);
    expect(res.out).not.toContain("s-none");
    expect(res.out).toContain(
      `KEPT repo=${SLUG} branch=s-extra pr=#14 state=MERGED reason=commits_not_in_pr\n`,
    );
    expect(res.out).toContain(
      `KEPT repo=${SLUG} branch=s-dirty pr=#15 state=MERGED worktree=${r.wt("s-dirty")} reason=uncommitted files=1\n`,
    );
    expect(res.out).toContain(
      `KEPT repo=${SLUG} branch=s-locked pr=#16 worktree=${r.wt("s-locked")} reason=locked\n`,
    );
    expect(res.out).toContain(
      `KEPT repo=${SLUG} branch=s-used pr=#17 worktree=${r.wt("s-used")} reason=in_use\n`,
    );
    expect(res.out).not.toContain("s-flight");
    expect(NodeFS.existsSync(r.wt("s-flight"))).toBe(true);
    expect(r.hasBranch("main")).toBe(true);

    const log = NodeFS.readFileSync(NodePath.join(sb.root, "sweep.log"), "utf8");
    expect(log).toMatch(/^\S+ WOULD_SWEEP repo=/m);
    expect(log).toMatch(/^\S+ SWEPT repo=sample-owner\/sample-repo branch=s-merged /m);
  });

  it("goes with no PR once main holds the tip and a day passed, archives stale work, and never sweeps when GitHub does not answer", async () => {
    const r = declaredRepo();
    const { sb } = r;
    const at = (daysAgo: number) => ({ GIT_COMMITTER_DATE: `@${NOW_S - daysAgo * 86_400} +0000` });
    sb.git(
      r.primary,
      ["worktree", "add", "-q", "-b", "s-stale", r.wt("s-stale"), "origin/main"],
      at(2),
    );
    sb.git(r.wt("s-stale"), ["push", "-q", "origin", "s-stale"]);
    const work = (name: string) => {
      sb.git(r.primary, ["worktree", "add", "-q", "-b", name, r.wt(name), "origin/main"], at(10));
      NodeFS.writeFileSync(NodePath.join(r.wt(name), `${name}.txt`), `${name}\n`);
      sb.git(r.wt(name), ["add", "-A"]);
      sb.git(r.wt(name), ["commit", "-qm", name], at(10));
    };
    work("s-arch");
    work("s-archdirty");
    NodeFS.writeFileSync(NodePath.join(r.wt("s-archdirty"), "wip.txt"), "wip\n");
    for (let i = 0; i < 100; i++)
      sb.git(r.primary, ["commit", "-q", "--allow-empty", "-m", `main ${i}`], at(9));
    sb.git(r.primary, ["push", "-q", "origin", "main"]);
    const archTip = sb.git(r.primary, ["rev-parse", "s-arch"]);

    NodeFS.writeFileSync(NodePath.join(sb.tmp, "gh-fail"), "");
    const silent = await r.sweep();
    expect(silent.out).not.toContain("SWEPT");
    expect(NodeFS.existsSync(r.wt("s-stale"))).toBe(true);
    NodeFS.rmSync(NodePath.join(sb.tmp, "gh-fail"));

    const res = await r.sweep();
    expect(res.out).toContain(
      `SWEPT repo=${SLUG} branch=s-stale pr=none state=NONE worktree=${r.wt("s-stale")} remote=left\n`,
    );
    expect(r.remoteHas("s-stale")).toBe(true);
    expect(res.out).toMatch(
      new RegExp(
        `ARCHIVED repo=${SLUG} branch=s-arch pr=none state=NONE worktree=${r.wt("s-arch")} why=stale ref=refs/archive/\\d{4}-\\d{2}-\\d{2}/s-arch\\n`,
      ),
    );
    expect(NodeFS.existsSync(r.wt("s-arch"))).toBe(false);
    expect(r.hasBranch("s-arch")).toBe(false);
    expect(
      sb.git(r.primary, ["for-each-ref", "--format=%(objectname)", "refs/archive/*/s-arch"]),
    ).toBe(archTip);
    expect(res.out).toContain(
      `KEPT repo=${SLUG} branch=s-archdirty pr=none state=NONE worktree=${r.wt("s-archdirty")} reason=uncommitted files=1\n`,
    );
    expect(r.hasBranch("s-archdirty")).toBe(true);
  });

  it("never reads an undeclared repo, even under a registration, and refuses a DIR no submit registered", async () => {
    const r = declaredRepo();
    const { sb } = r;
    const raw = sb.seed("sample-owner/raw-repo");
    writeRegistration(sb.root, "sample-owner/raw-repo", {
      primary: raw,
      remoteUrl: "https://github.com/sample-owner/raw-repo.git",
    });
    const rawWt = NodePath.join(sb.tmp, "raw-lane");
    sb.git(raw, ["worktree", "add", "-q", "-b", "r-merged", rawWt, "origin/main"]);
    sb.pr("sample-owner/raw-repo", 1, "MERGED", "r-merged", sb.git(rawWt, ["rev-parse", "HEAD"]));
    const res = await r.sweep();
    expect(res.code).toBe(0);
    expect(res.out).not.toContain("r-merged");
    expect(NodeFS.existsSync(rawWt)).toBe(true);

    // As the legacy queue: a registered but undeclared repo named by hand is left alone, unread.
    expect(await r.sweep([raw])).toEqual({ code: 0, out: "", err: "" });
    expect(NodeFS.existsSync(rawWt)).toBe(true);
    const stray = sb.seed("sample-owner/stray-repo", DECLARED);
    expect(await r.sweep([stray])).toEqual({
      code: 1,
      out: "",
      err: `ship-queue: ${stray} does not ship through this queue, so the queue does not sweep it.\n`,
    });
    const third = sb.seed("other-owner/lib");
    writeRegistration(sb.root, "other-owner/lib", { primary: third, remoteUrl: "x" });
    expect((await r.sweep(["--dry-run", third])).code).toBe(1);
    expect((await r.sweep(["--dry-run", r.primary])).code).toBe(0);
  });

  it("refuses with no owner to scope the sweep", async () => {
    const sb = makeSandbox();
    NodeFS.writeFileSync(NodePath.join(sb.tmp, "no-user"), "");
    const io = sb.io();
    const code = await runSweepSubcommand(
      sb.root,
      [],
      io,
      { run: sb.run, clock },
      { exemptRepos: new Set() },
    );
    expect(code).toBe(1);
    expect(io.err()).toBe(
      "ship-queue sweep: fatal: cannot resolve repository owner. Configure owner in ~/.local/lib/marscode/storage.json or git config github.user\n",
    );
  });

  it("never deletes a worktree that gains uncommitted files before removal, and --dry-run mutates no git refs", async () => {
    const r = declaredRepo();
    const { sb } = r;
    const sha = r.lane("s-raced");
    sb.pr(SLUG, 31, "MERGED", "s-raced", sha);
    const wt = r.wt("s-raced");

    // Simulate a file saved right before removeCleanWorktree runs: without --force, git refuses.
    const saved = NodePath.join(wt, "late-edit.txt");
    NodeFS.writeFileSync(saved, "keep me\n");
    expect(await removeCleanWorktree(sb.run, r.primary, wt)).toBe(false);
    expect(NodeFS.existsSync(saved)).toBe(true);
    NodeFS.rmSync(saved);

    // --dry-run must not run git fetch --prune or git worktree prune.
    const mutatingGitCalls: string[] = [];
    const io = sb.io();
    const code = await runSweepSubcommand(
      sb.root,
      ["--dry-run"],
      io,
      {
        run: (input) => {
          if (
            input.command === "git" &&
            (input.args.includes("fetch") || input.args.includes("prune"))
          ) {
            mutatingGitCalls.push(input.args.join(" "));
          }
          return sb.run(input);
        },
        clock,
      },
      {
        exemptRepos: new Set(),
        inUseSources: {
          home: NodePath.join(sb.tmp, "home"),
          runtimeDir: NodePath.join(sb.tmp, "run"),
          procRoot: "/proc",
          nowMs: NOW_S * 1000,
        },
      },
    );
    expect(code).toBe(0);
    expect(mutatingGitCalls).toEqual([]);
    expect(io.out()).toContain(`WOULD_SWEEP repo=${SLUG} branch=s-raced pr=#31`);
  });

  it("avoids core.hooksPath=/dev/null on worktree/update-ref/fetch/config writes while keeping hook-free leased deletes", async () => {
    const r = declaredRepo();
    const { sb } = r;
    const sha = r.lane("s-hooks");
    sb.git(r.primary, ["config", "branch.s-hooks.remote", "origin"]);
    sb.git(r.primary, ["config", "branch.s-hooks.merge", "refs/heads/s-hooks"]);
    sb.git(r.primary, ["config", "branch.s-hooks.sub.remote", "origin"]);
    sb.pr(SLUG, 32, "MERGED", "s-hooks", sha);
    const badCalls: string[] = [];
    const deletePushCalls: string[] = [];
    const events: string[] = [];
    const io = sb.io();
    const code = await runSweepSubcommand(
      sb.root,
      [],
      io,
      {
        run: (input) => {
          if (input.command === "git") {
            const hasNoHooks = input.args.some((arg) => arg.includes("core.hooksPath=/dev/null"));
            if (input.args.includes("--remove-section")) {
              badCalls.push(input.args.join(" "));
            }
            if (
              hasNoHooks &&
              input.args.some((arg) => ["worktree", "update-ref", "fetch"].includes(arg))
            ) {
              badCalls.push(input.args.join(" "));
            }
            if (
              hasNoHooks &&
              input.args.includes("config") &&
              input.args.some((arg) => arg === "--unset-all" || arg === "--unset")
            ) {
              badCalls.push(input.args.join(" "));
            }
            if (input.args.includes("push")) {
              if (!hasNoHooks) badCalls.push(input.args.join(" "));
              deletePushCalls.push(input.args.join(" "));
            }
          }
          return sb.run(input);
        },
        clock,
      },
      {
        exemptRepos: new Set(),
        inUseSources: {
          home: NodePath.join(sb.tmp, "home"),
          runtimeDir: NodePath.join(sb.tmp, "run"),
          procRoot: "/proc",
          nowMs: NOW_S * 1000,
        },
        onEntry: (entry) => events.push(`${entry.action}:${entry.branch}`),
      },
    );
    expect(code).toBe(0);
    expect(badCalls).toEqual([]);
    expect(deletePushCalls).toHaveLength(1);
    expect(events).toEqual(["swept:s-hooks"]);
    expect(io.out()).toContain(`SWEPT repo=${SLUG} branch=s-hooks pr=#32`);
    expect(() => sb.git(r.primary, ["config", "--get", "branch.s-hooks.remote"])).toThrow();
    expect(sb.git(r.primary, ["config", "--get", "branch.s-hooks.sub.remote"])).toBe("origin");
  });

  it("aborts repository sweep without deleting refs when git worktree list fails", async () => {
    const r = declaredRepo();
    const { sb } = r;
    const sha = r.lane("s-list-fail");
    sb.pr(SLUG, 33, "MERGED", "s-list-fail", sha);
    const mutations: string[] = [];
    const events: string[] = [];
    const io = sb.io();
    const code = await runSweepSubcommand(
      sb.root,
      [],
      io,
      {
        run: (input) => {
          if (input.command === "git" && input.args[0] === "worktree" && input.args[1] === "list") {
            return Promise.resolve({ exitCode: 124, stdout: "", stderr: "timed out" });
          }
          if (
            input.command === "git" &&
            input.args.some((arg) => arg === "update-ref" || arg === "remove")
          ) {
            mutations.push(input.args.join(" "));
          }
          return sb.run(input);
        },
        clock,
      },
      {
        exemptRepos: new Set(),
        inUseSources: {
          home: NodePath.join(sb.tmp, "home"),
          runtimeDir: NodePath.join(sb.tmp, "run"),
          procRoot: "/proc",
          nowMs: NOW_S * 1000,
        },
        onEntry: (entry) => events.push(`${entry.action}:${entry.reason ?? ""}`),
      },
    );
    expect(code).toBe(0);
    expect(mutations).toEqual([]);
    expect(events).toEqual(["kept:worktree_list_failed"]);
    expect(r.hasBranch("s-list-fail")).toBe(true);
    expect(io.out()).toContain(`KEPT repo=${SLUG} reason=worktree_list_failed`);
  });
});
