// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Real concurrency regression tests for non-blocking per-repo worker dispatch.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { runShipQueueCli } from "./cli.ts";
import { readJob, registerWatcher } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { currentProcessIdentity, isProcessAlive } from "./processIdentity.ts";
import { submitJob } from "./submit.ts";
import type { ShipForge, ShipQueueDeps } from "./types.ts";
import { dispatchRepoDrains } from "./worker.ts";
import { runWork } from "./workerLoop.ts";

const SELF = currentProcessIdentity();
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

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRepoFixture(baseDir: string, slug: string) {
  const [owner, name] = slug.split("/");
  const safe = slug.replace("/", "_");
  const remote = NodePath.join(baseDir, "remotes", owner!, `${name!}.git`);
  const primary = NodePath.join(baseDir, safe);
  NodeFS.mkdirSync(remote, { recursive: true });
  git(remote, ["init", "--bare", "-b", "main"]);
  git(baseDir, ["clone", "-q", remote, primary]);
  git(primary, ["config", "user.name", "Test User"]);
  git(primary, ["config", "user.email", "test@example.invalid"]);
  NodeFS.writeFileSync(NodePath.join(primary, "README.md"), `# ${slug}\n`);
  git(primary, ["add", "README.md"]);
  git(primary, ["commit", "-m", "initial"]);
  git(primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  git(primary, ["remote", "set-head", "origin", "main"]);

  let branchCount = 0;
  const makeBranchWorktree = (name: string, file: string, content: string): string => {
    branchCount += 1;
    const wt = NodePath.join(baseDir, `${safe}-wt-${branchCount}`);
    git(primary, ["worktree", "add", "-q", "-b", name, wt, "origin/main"]);
    git(wt, ["config", "user.name", "Test User"]);
    git(wt, ["config", "user.email", "test@example.invalid"]);
    NodeFS.writeFileSync(NodePath.join(wt, file), content);
    git(wt, ["add", file]);
    git(wt, ["commit", "-m", `add ${file}`]);
    return wt;
  };

  const mergeClone = NodePath.join(baseDir, `${safe}-forge`);
  git(baseDir, ["clone", "-q", remote, mergeClone]);
  git(mergeClone, ["config", "user.name", "Fixture Forge"]);
  git(mergeClone, ["config", "user.email", "forge@example.invalid"]);

  return { slug, remote, primary, mergeClone, makeBranchWorktree };
}

function makeMultiRepoForge(
  repos: ReadonlyMap<string, ReturnType<typeof makeRepoFixture>>,
): ShipForge {
  let prSeq = 0;
  const prs = new Map<
    number,
    { repo: string; head: string; base: string; title: string; open: boolean }
  >();
  const merged = new Set<number>();

  return {
    isPullRequestMerged: async ({ number }) => merged.has(number),
    findOpenPullRequest: async ({ repo, head }) => {
      for (const [number, pr] of prs) {
        if (pr.open && pr.repo === repo && pr.head === head) return { number };
      }
      return null;
    },
    createPullRequest: async ({ repo, head, base, title }) => {
      prSeq += 1;
      prs.set(prSeq, { repo, head, base, title, open: true });
      return { number: prSeq };
    },
    mergePullRequest: async ({ number, headSha, title }) => {
      const pr = prs.get(number);
      if (!pr || !pr.open) return { exitCode: 1, message: "no open PR" };
      const fx = repos.get(pr.repo)!;
      git(fx.mergeClone, ["fetch", "-q", "origin", pr.base, pr.head]);
      git(fx.mergeClone, ["checkout", "-q", "-B", pr.base, `origin/${pr.base}`]);
      const remoteHead = git(fx.mergeClone, ["rev-parse", `origin/${pr.head}`]);
      if (remoteHead !== headSha) return { exitCode: 75, message: "head moved" };
      git(fx.mergeClone, ["merge", "--squash", remoteHead]);
      git(fx.mergeClone, ["commit", "-q", "-m", title]);
      git(fx.mergeClone, ["push", "-q", "origin", pr.base]);
      pr.open = false;
      merged.add(number);
      return { exitCode: 0, message: "merged" };
    },
  };
}

describe("ship-queue worker cross-repo concurrency", () => {
  it("dispatches a newly submitted repo immediately while another repo's backlog is still draining", async () => {
    const dir = makeTempDir("sq-concurrency-");
    const root = NodePath.join(dir, "queue");
    NodeFS.mkdirSync(root, { recursive: true });

    const repoA = makeRepoFixture(dir, "acme-fixture/repo-alpha");
    const repoB = makeRepoFixture(dir, "acme-fixture/repo-beta");
    const repos = new Map([
      [repoA.slug, repoA],
      [repoB.slug, repoB],
    ]);

    const wtA1 = repoA.makeBranchWorktree("feat/1-a1", "a1.txt", "a1\n");
    const wtA2 = repoA.makeBranchWorktree("feat/2-a2", "a2.txt", "a2\n");
    const wtB1 = repoB.makeBranchWorktree("feat/1-b1", "b1.txt", "b1\n");

    let markA1InFlight!: () => void;
    const a1InFlight = new Promise<void>((resolve) => {
      markA1InFlight = resolve;
    });
    let releaseA1!: () => void;
    const a1Gate = new Promise<void>((resolve) => {
      releaseA1 = resolve;
    });

    const completedOrder: string[] = [];
    let seconds = 0;
    const baseMs = Date.UTC(2026, 0, 1);
    const clock = {
      now: () => new Date(baseMs + seconds++ * 1000).toISOString(),
    };

    const deps: ShipQueueDeps = {
      root,
      run: nodeProcessRunner,
      forge: makeMultiRepoForge(repos),
      guard: {
        inspect: () => undefined,
        check: async () => ({ ok: true }),
      },
      secretScan: async ({ worktree }) => {
        if (worktree === wtA1) {
          markA1InFlight();
          await a1Gate;
        }
        return [];
      },
      hygieneScan: async () => ({ kind: "pass", log: "hygiene: clean" }),
      commentHygieneScan: async () => ({ ok: true }),
      declarationChallenge: undefined,
      ciPlacer: undefined,
      ensureRemoteHostCurrent: undefined,
      onMerged: undefined,
      clock,
      isProcessAlive: () => true,
      self: SELF,
      watcherWaitMs: 5_000,
    };

    // Submit Repo A's two-job backlog first (before Repo B exists in the queue).
    const a1 = await submitJob(deps, {
      worktree: wtA1,
      branch: "feat/1-a1",
      title: "feat: a1",
      body: "Closes #1\n",
      identity: {},
    });
    const a2 = await submitJob(deps, {
      worktree: wtA2,
      branch: "feat/2-a2",
      title: "feat: a2",
      body: "Closes #2\n",
      identity: {},
    });
    if (!a1.ok || !a2.ok)
      throw new Error(`submit failed: ${!a1.ok ? a1.reason : !a2.ok ? a2.reason : ""}`);
    registerWatcher(root, a1.id, SELF);
    registerWatcher(root, a2.id, SELF);

    let b1Id = "";
    let markB1Done!: () => void;
    const b1Done = new Promise<void>((resolve) => {
      markB1Done = resolve;
    });
    const out: string[] = [];
    const workerPromise = runShipQueueCli(["work"], {
      deps,
      io: {
        stdout: (line) => {
          out.push(line);
          const m = /ended job=(\d+)/.exec(line);
          if (m?.[1]) {
            completedOrder.push(m[1]);
            if (m[1] === b1Id) markB1Done();
          }
        },
        stderr: () => {},
        env: {},
        cwd: dir,
      },
      workTickMs: 25,
    });

    // Wait until Repo A's first job is actively running inside the worker.
    await a1InFlight;

    // Now submit Repo B while Repo A's backlog is mid-flight.
    const b1 = await submitJob(deps, {
      worktree: wtB1,
      branch: "feat/1-b1",
      title: "feat: b1",
      body: "Closes #3\n",
      identity: {},
    });
    if (!b1.ok) throw new Error(`submit b1 failed: ${b1.reason}`);
    b1Id = b1.id;
    registerWatcher(root, b1.id, SELF);

    // Wait until Repo B completes while Repo A's first job is STILL blocked.
    await b1Done;

    expect(readJob(root, b1.id)?.state).toBe("done");
    expect(readJob(root, a1.id)?.state).toBe("running");
    expect(readJob(root, a2.id)?.state).toBe("queued");

    // Release Repo A and verify the rest of its backlog finishes in order and worker exits 0.
    releaseA1();
    const exitCode = await workerPromise;
    expect(exitCode).toBe(0);
    expect(readJob(root, a1.id)?.state).toBe("done");
    expect(readJob(root, a2.id)?.state).toBe("done");
    expect(completedOrder).toEqual([b1.id, a1.id, a2.id]);
    expect(out.some((l) => l.includes(`ended job=${b1.id}`))).toBe(true);
  });

  it("unblocks sibling PRs on the same repo when a merged job hands off its lock for post-merge deploy", async () => {
    const dir = makeTempDir("sq-deploy-handoff-");
    const root = NodePath.join(dir, "queue");
    NodeFS.mkdirSync(root, { recursive: true });

    const repo = makeRepoFixture(dir, "acme-fixture/deploy-repo");
    NodeFS.mkdirSync(NodePath.join(repo.primary, "scripts"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(repo.primary, ".tree-guard.conf"),
      "ship_repo=deploy-repo\nship_deploy=scripts/deploy.sh\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repo.primary, "scripts", "deploy.sh"),
      "#!/usr/bin/env bash\nexit 0\n",
      { mode: 0o755 },
    );
    git(repo.primary, ["add", ".tree-guard.conf", "scripts/deploy.sh"]);
    git(repo.primary, ["commit", "-m", "declare ship_deploy"]);
    git(repo.primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);

    const wt1 = repo.makeBranchWorktree("feat/1-first", "one.txt", "1\n");
    const wt2 = repo.makeBranchWorktree("feat/2-second", "two.txt", "2\n");

    let markJob1Waiting!: () => void;
    const job1Waiting = new Promise<void>((resolve) => {
      markJob1Waiting = resolve;
    });
    let releaseJob1Prompt!: () => void;
    const job1PromptGate = new Promise<void>((resolve) => {
      releaseJob1Prompt = resolve;
    });
    let j1Id = "";
    let job1ApprovalCalls = 0;

    let seconds = 0;
    const baseMs = Date.UTC(2026, 0, 1);
    const deps: ShipQueueDeps = {
      root,
      run: nodeProcessRunner,
      forge: makeMultiRepoForge(new Map([[repo.slug, repo]])),
      guard: {
        inspect: () => undefined,
        check: async () => ({ ok: true }),
      },
      secretScan: async () => [],
      hygieneScan: async () => ({ kind: "skip", log: "skip" }),
      commentHygieneScan: async () => ({ ok: true }),
      clock: { now: () => new Date(baseMs + seconds++ * 1000).toISOString() },
      isProcessAlive,
      self: SELF,
      watcherWaitMs: 60_000,
      requestDeployApproval: async ({ jobId }) => {
        if (jobId === j1Id) {
          job1ApprovalCalls += 1;
          markJob1Waiting();
          await job1PromptGate;
        }
        return { ok: false, skipped: true };
      },
    };

    const j1 = await submitJob(deps, {
      worktree: wt1,
      branch: "feat/1-first",
      title: "feat: first",
      body: "Closes #10\n",
      identity: {},
    });
    if (!j1.ok) throw new Error(`submit j1 failed: ${j1.reason}`);
    j1Id = j1.id;
    const j2 = await submitJob(deps, {
      worktree: wt2,
      branch: "feat/2-second",
      title: "feat: second",
      body: "Closes #11\n",
      identity: {},
    });
    if (!j2.ok) throw new Error(`submit j2 failed: ${j2.reason}`);
    registerWatcher(root, j1.id, SELF);
    registerWatcher(root, j2.id, SELF);

    const activeRepos = new Map<string, Promise<void>>();
    let markJ1Done!: () => void;
    const j1Done = new Promise<void>((resolve) => {
      markJ1Done = resolve;
    });
    let markJ2Done!: () => void;
    const j2Done = new Promise<void>((resolve) => {
      markJ2Done = resolve;
    });
    const ended: string[] = [];
    const onEnded = (id: string) => {
      ended.push(id);
      if (id === j1.id) markJ1Done();
      if (id === j2.id) markJ2Done();
    };

    expect(dispatchRepoDrains(deps, activeRepos, { onEnded })).toBe(1);

    await job1Waiting;
    await expect
      .poll(() => ({
        waitingFor: readJob(root, j1.id)?.waiting_for,
        active: activeRepos.has(repo.slug),
      }))
      .toEqual({ waitingFor: "deploy", active: false });

    // Next dispatch tick must immediately start sibling job 2 without re-picking job 1.
    expect(dispatchRepoDrains(deps, activeRepos, { onEnded })).toBe(1);

    await j2Done;
    expect(readJob(root, j2.id)?.state).toBe("done");
    expect(job1ApprovalCalls).toBe(1);

    releaseJob1Prompt();
    await j1Done;
    expect(readJob(root, j1.id)?.state).toBe("done");
    expect(ended).toEqual([j2.id, j1.id]);
  });

  it("waits for an in-flight interactive post-merge deploy before reaping the worker scope on SIGTERM", async () => {
    const dir = makeTempDir("sq-deploy-reap-order-");
    const root = NodePath.join(dir, "queue");
    NodeFS.mkdirSync(root, { recursive: true });

    const repo = makeRepoFixture(dir, "acme-fixture/deploy-reap-repo");
    NodeFS.mkdirSync(NodePath.join(repo.primary, "scripts"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(repo.primary, ".tree-guard.conf"),
      "ship_repo=deploy-reap-repo\nship_deploy=scripts/deploy.sh\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repo.primary, "scripts", "deploy.sh"),
      "#!/usr/bin/env bash\nexit 0\n",
      { mode: 0o755 },
    );
    git(repo.primary, ["add", ".tree-guard.conf", "scripts/deploy.sh"]);
    git(repo.primary, ["commit", "-m", "declare ship_deploy"]);
    git(repo.primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);

    const wt = repo.makeBranchWorktree("feat/1-deploy-reap", "one.txt", "1\n");

    let markDeployWaiting!: () => void;
    const deployWaiting = new Promise<void>((resolve) => {
      markDeployWaiting = resolve;
    });
    let releaseDeploy!: () => void;
    const deployGate = new Promise<void>((resolve) => {
      releaseDeploy = resolve;
    });
    const events: string[] = [];

    let seconds = 0;
    const baseMs = Date.UTC(2026, 0, 1);
    const deps: ShipQueueDeps = {
      root,
      run: nodeProcessRunner,
      forge: makeMultiRepoForge(new Map([[repo.slug, repo]])),
      guard: {
        inspect: () => undefined,
        check: async () => ({ ok: true }),
      },
      secretScan: async () => [],
      hygieneScan: async () => ({ kind: "skip", log: "skip" }),
      commentHygieneScan: async () => ({ ok: true }),
      clock: { now: () => new Date(baseMs + seconds++ * 1000).toISOString() },
      isProcessAlive,
      self: SELF,
      watcherWaitMs: 60_000,
      requestDeployApproval: async () => {
        markDeployWaiting();
        await deployGate;
        events.push("deploy-finished");
        return { ok: false, skipped: true };
      },
    };

    const job = await submitJob(deps, {
      worktree: wt,
      branch: "feat/1-deploy-reap",
      title: "feat: deploy reap ordering",
      body: "Closes #12\n",
      identity: {},
    });
    if (!job.ok) throw new Error(`submit failed: ${job.reason}`);
    registerWatcher(root, job.id, SELF);

    const workerPromise = runWork(
      deps,
      {
        stdout: () => {},
        env: {},
        reapScope: async () => {
          events.push("reap");
        },
      },
      false,
      25,
    );

    await deployWaiting;
    await expect.poll(() => readJob(root, job.id)?.waiting_for).toBe("deploy");

    // Request graceful shutdown while the interactive post-merge deploy has already released activeRepos.
    process.emit("SIGTERM");
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([]);

    releaseDeploy();
    expect(await workerPromise).toBe(0);
    expect(readJob(root, job.id)?.state).toBe("done");
    expect(events).toEqual(["deploy-finished", "reap"]);
  });
});
