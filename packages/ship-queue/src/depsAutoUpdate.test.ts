// @effect-diagnostics nodeBuiltinImport:off - End-to-end tests for bounded automatic dependency approval, preparation, submission, and unattended worker execution.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { autoApproveDueDepReports, runDueDepAutoUpdates } from "./depsAutoUpdate.ts";
import { decideShipQueueDeps } from "./depsEngine.ts";
import { recordDepAttemptOutcome } from "./depsGate.ts";
import { readRepoDependencyFilesAtRef } from "./depsRepoFiles.ts";
import { evaluateDepsGate } from "./depsGateEval.ts";
import { scanShipQueueDepsRepo } from "./depsScan.ts";
import { SqliteDepsStore } from "./depsStore.ts";
import type { DepReportRecord } from "./depsTypes.ts";
import { readJob, updateJob, writeRegistration } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { bodyProblem } from "./submit.ts";
import type { ShipQueueDeps } from "./types.ts";
import { cancelJob, runJob } from "./worker.ts";

const tempDirs: string[] = [];

function mkTemp(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const TEST_GIT = NodeFS.existsSync("/usr/bin/git") ? "/usr/bin/git" : "git";

function git(cwd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync(TEST_GIT, args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function makeFixtureRepo(
  root: string,
  name: string,
  slug: string,
): {
  readonly bare: string;
  readonly primary: string;
  readonly head: string;
} {
  const bare = NodePath.join(root, `${name}.git`);
  const primary = NodePath.join(root, name);
  NodeFS.mkdirSync(bare, { recursive: true });
  git(bare, ["init", "--bare", "-b", "main"]);
  git(root, ["clone", bare, primary]);
  git(primary, ["config", "user.email", "ci@example.test"]);
  git(primary, ["config", "user.name", "CI"]);
  NodeFS.writeFileSync(
    NodePath.join(primary, "package.json"),
    `${JSON.stringify({ name, version: "1.0.0", dependencies: { foo: "1.0.0" } }, null, 2)}\n`,
  );
  git(primary, ["add", "package.json"]);
  git(primary, ["commit", "-m", "initial"]);
  git(primary, ["push", "-u", "origin", "main"]);
  git(primary, ["remote", "set-url", "origin", `https://github.com/${slug}.git`]);
  git(primary, ["remote", "set-url", "--push", "origin", bare]);
  git(primary, ["update-ref", "refs/remotes/origin/main", git(primary, ["rev-parse", "HEAD"])]);
  git(primary, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  return { bare, primary, head: git(primary, ["rev-parse", "HEAD"]) };
}

function makeShipDeps(
  queueRoot: string,
  bareRepo: string,
  spies?: {
    readonly onCreatePr?: () => void;
    readonly onMergePr?: () => void;
  },
): ShipQueueDeps {
  return {
    root: queueRoot,
    run: nodeProcessRunner,
    forge: {
      repoVisibility: async () => "private",
      findOpenPullRequest: async () => null,
      createPullRequest: async () => {
        spies?.onCreatePr?.();
        return { number: 99 };
      },
      isPullRequestMerged: async () => false,
      mergePullRequest: async ({ headSha }) => {
        spies?.onMergePr?.();
        git(bareRepo, ["update-ref", "refs/heads/main", headSha]);
        return { exitCode: 0, message: "merged" };
      },
    },
    guard: {
      inspect: () => undefined,
      check: async () => ({ ok: true }),
    },
    secretScan: async () => [],
    hygieneScan: async () => ({ kind: "pass", log: "hygiene: clean\n" }),
    commentHygieneScan: async () => ({ ok: true }),
    clock: { now: () => "2026-12-07T12:00:00.000Z" },
    isProcessAlive: () => false,
    self: { pid: process.pid, startTicks: "1" },
    watcherWaitMs: 60_000,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("depsAutoUpdate", () => {
  it("auto-approves, prepares, commits, submits, and executes unattended without enabling a blocking hold", async () => {
    const root = mkTemp("sq-deps-auto-");
    const queueRoot = NodePath.join(root, "queue");
    const ciMarker = NodePath.join(root, "ci-ran.txt");
    const repoA = makeFixtureRepo(root, "repo-a", "acme/repo-a");
    const repoB = makeFixtureRepo(root, "repo-b", "acme/repo-b");

    // Declare both ship_body_check (which requires Closes #N) and ship_ci to prove auto_deps
    // skips ship_body_check while still running ship_ci before direct fast-forward landing.
    git(repoA.primary, ["remote", "set-url", "origin", repoA.bare]);
    NodeFS.mkdirSync(NodePath.join(repoA.primary, "scripts"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(repoA.primary, "scripts", "body-check.sh"),
      '#!/bin/sh\ngrep -q "Closes #" "$1" || { echo "missing Closes #"; exit 1; }\n',
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(
      NodePath.join(repoA.primary, "scripts", "ci.sh"),
      `#!/bin/sh\necho "ran" > "${ciMarker}"\n`,
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(
      NodePath.join(repoA.primary, ".tree-guard.conf"),
      "ship_body_check=scripts/body-check.sh\nship_ci=scripts/ci.sh\n",
    );
    git(repoA.primary, ["add", ".tree-guard.conf", "scripts/body-check.sh", "scripts/ci.sh"]);
    git(repoA.primary, ["commit", "-m", "add ship steps"]);
    git(repoA.primary, ["push", "origin", "main"]);
    const repoAHead = git(repoA.primary, ["rev-parse", "HEAD"]);
    git(repoA.primary, ["remote", "set-url", "origin", "https://github.com/acme/repo-a.git"]);
    git(repoA.primary, ["remote", "set-url", "--push", "origin", repoA.bare]);
    git(repoA.primary, ["update-ref", "refs/remotes/origin/main", repoAHead]);

    writeRegistration(queueRoot, "acme/repo-a", {
      primary: repoA.primary,
      remoteUrl: "https://github.com/acme/repo-a.git",
    });
    writeRegistration(queueRoot, "acme/repo-b", {
      primary: repoB.primary,
      remoteUrl: "https://github.com/acme/repo-b.git",
    });

    const filesA = (
      await readRepoDependencyFilesAtRef({
        repoDir: repoA.primary,
        ref: "origin/main",
        run: nodeProcessRunner,
      })
    ).files;
    const filesB = (
      await readRepoDependencyFilesAtRef({
        repoDir: repoB.primary,
        ref: "origin/main",
        run: nodeProcessRunner,
      })
    ).files;

    const now = 1_796_650_000;
    const reportA: DepReportRecord = {
      id: "acme_repo-a:rep1",
      status: "pending",
      created: now - 100,
      files: filesA,
      updates: [
        {
          packageFile: "package.json",
          depName: "foo",
          currentValue: "1.0.0",
          newValue: "1.1.0",
        },
      ],
      lookup: "renovate",
    };
    const reportB: DepReportRecord = {
      id: "acme_repo-b:rep2",
      status: "pending",
      created: now - 50,
      files: filesB,
      updates: [
        {
          packageFile: "package.json",
          depName: "foo",
          currentValue: "1.0.0",
          newValue: "1.2.0",
        },
      ],
      lookup: "renovate",
    };

    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState({ repo: "acme_repo-a", holding: false, report: reportA }, now);
      store.saveRepoState({ repo: "acme_repo-b", holding: false, report: reportB }, now);
    } finally {
      store.close();
    }

    const updatedPkg = `${JSON.stringify({ name: "repo-a", version: "1.0.0", dependencies: { foo: "1.1.0" } }, null, 2)}\n`;
    const patchText = [
      "diff --git a/package.json b/package.json",
      "--- a/package.json",
      "+++ b/package.json",
      "@@ -2,5 +2,5 @@",
      '   "name": "repo-a",',
      '   "version": "1.0.0",',
      '   "dependencies": {',
      '-    "foo": "1.0.0"',
      '+    "foo": "1.1.0"',
      "   }",
      " }",
      "",
    ].join("\n");

    const launchedJobs: string[] = [];
    let prCreates = 0;
    let prMerges = 0;
    const shipDeps = makeShipDeps(queueRoot, repoA.bare, {
      onCreatePr: () => {
        prCreates += 1;
      },
      onMergePr: () => {
        prMerges += 1;
      },
    });

    const res = await runDueDepAutoUpdates({
      queueRoot,
      nowEpochSec: () => now,
      maxActiveAutoUpdates: 1,
      shipDeps,
      runPrepare: async ({ bundleDir }) => {
        NodeFS.mkdirSync(bundleDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(bundleDir, "changes.patch"), patchText);
        const expectedSha = await import("node:crypto").then((c) =>
          c.createHash("sha256").update(updatedPkg).digest("hex"),
        );
        return {
          base: repoAHead,
          files: { "package.json": expectedSha },
          patch: "changes.patch",
          updates: [],
        };
      },
      launchWorker: (_root, jobId) => {
        launchedJobs.push(jobId);
      },
    });

    expect(res.failed).toEqual([]);
    expect(res.autoApproved).toHaveLength(1);
    expect(res.prepared).toHaveLength(1);
    expect(res.submitted).toHaveLength(1);
    expect(res.submitted[0]?.repo).toBe("acme_repo-a");
    expect(launchedJobs).toEqual([res.submitted[0]!.jobId]);

    const afterStore = new SqliteDepsStore(queueRoot);
    try {
      const stateA = afterStore.getRepoState("acme_repo-a");
      const stateB = afterStore.getRepoState("acme_repo-b");
      expect(stateA?.holding).toBe(false);
      expect(stateA?.attempt?.auto).toBe(true);
      expect(stateA?.attempt?.status).toBe("ready");
      expect(stateA?.attempt?.job).toBe(res.submitted[0]!.jobId);
      expect(stateB?.attempt).toBeUndefined();
    } finally {
      afterStore.close();
    }

    const job = readJob(queueRoot, res.submitted[0]!.jobId);
    expect(job?.auto_deps).toBe(true);

    const secondPass = await autoApproveDueDepReports({
      queueRoot,
      nowEpochSec: () => now + 10,
      maxActiveAutoUpdates: 1,
    });
    expect(secondPass.approved).toEqual([]);

    const prevEnv = process.env.SHIP_QUEUE_DATA_ROOT;
    try {
      git(repoA.primary, ["remote", "set-url", "origin", repoA.bare]);
      git(job!.worktree, ["remote", "set-url", "origin", repoA.bare]);
      const step = await runJob(shipDeps, job!.id);
      expect(step).toBe("ended");
    } finally {
      if (prevEnv !== undefined) process.env.SHIP_QUEUE_DATA_ROOT = prevEnv;
    }

    const endedJob = readJob(queueRoot, job!.id);
    expect(endedJob?.state).toBe("done");
    expect(endedJob?.reason).toBeUndefined();
    expect(endedJob?.pr).toBeUndefined();
    expect(endedJob?.merge_exit).toBe(0);
    expect(prCreates).toBe(0);
    expect(prMerges).toBe(0);
    expect(NodeFS.existsSync(ciMarker)).toBe(true);
    expect(git(repoA.bare, ["show", "refs/heads/main:package.json"])).toContain('"foo": "1.1.0"');
    expect(NodeFS.readFileSync(NodePath.join(repoA.primary, "package.json"), "utf8")).toContain(
      '"foo": "1.1.0"',
    );
  });

  it("cleans up worktree on submit failure and never loops on failed dependency files", async () => {
    const root = mkTemp("sq-deps-autofail-");
    const queueRoot = NodePath.join(root, "queue");
    const repoA = makeFixtureRepo(root, "repo-a", "acme/repo-a");
    writeRegistration(queueRoot, "acme/repo-a", {
      primary: repoA.primary,
      remoteUrl: "https://github.com/acme/repo-a.git",
    });

    const filesA = (
      await readRepoDependencyFilesAtRef({
        repoDir: repoA.primary,
        ref: "origin/main",
        run: nodeProcessRunner,
      })
    ).files;
    const now = 1_796_650_000;
    const report1: DepReportRecord = {
      id: "acme_repo-a:rep1",
      status: "pending",
      created: now - 10,
      files: filesA,
      updates: [
        { packageFile: "package.json", depName: "foo", currentValue: "1.0.0", newValue: "1.1.0" },
      ],
      lookup: "renovate",
    };

    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState({ repo: "acme_repo-a", holding: false, report: report1 }, now);
    } finally {
      store.close();
    }

    const patchText = [
      "diff --git a/package.json b/package.json",
      "--- a/package.json",
      "+++ b/package.json",
      "@@ -2,5 +2,5 @@",
      '   "name": "repo-a",',
      '   "version": "1.0.0",',
      '   "dependencies": {',
      '-    "foo": "1.0.0"',
      '+    "foo": "1.1.0"',
      "   }",
      " }",
      "",
    ].join("\n");

    const res = await runDueDepAutoUpdates({
      queueRoot,
      nowEpochSec: () => now,
      shipDeps: makeShipDeps(queueRoot, repoA.bare),
      runPrepare: async ({ bundleDir }) => {
        NodeFS.mkdirSync(bundleDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(bundleDir, "changes.patch"), patchText);
        return {
          base: repoA.head,
          files: {
            "package.json": "0000000000000000000000000000000000000000000000000000000000000000",
          },
          patch: "changes.patch",
          updates: [],
        };
      },
      launchWorker: () => {},
    });

    expect(res.submitted).toEqual([]);
    expect(res.failed).toHaveLength(1);

    const checkStore = new SqliteDepsStore(queueRoot);
    let failedWorktree = "";
    try {
      const state = checkStore.getRepoState("acme_repo-a");
      expect(state?.attempt?.status).toBe("failed");
      expect(state?.attempt?.error).toContain("differ from the prepared update");
      failedWorktree = state?.attempt?.worktree ?? "";
      expect(NodeFS.existsSync(failedWorktree)).toBe(false);
    } finally {
      checkStore.close();
    }

    const rescanSameFiles = await scanShipQueueDepsRepo(
      {
        queueRoot,
        nowEpochSec: () => now + 90_000,
        runRepoScan: async () => ({
          ...report1,
          id: "acme_repo-a:rep2",
          created: now + 90_000,
        }),
      },
      { repo: "acme_repo-a", due: true },
    );
    expect(rescanSameFiles.ok).toBe(true);
    expect(rescanSameFiles.skipped).toBe(false);

    const noLoop = await autoApproveDueDepReports({
      queueRoot,
      nowEpochSec: () => now + 90_010,
    });
    expect(noLoop.approved).toEqual([]);

    recordDepAttemptOutcome({
      queueRoot,
      repo: "acme_repo-a",
      jobId: "non-matching-job",
      outcome: "failed",
      error: "ignored",
    });
  });

  it("allows human reject after a failed auto attempt on a holding repo, reconciles cancelled jobs, and never destroys worktree on launchWorker error", async () => {
    const root = mkTemp("sq-deps-recover-");
    const queueRoot = NodePath.join(root, "queue");
    const repoA = makeFixtureRepo(root, "repo-a", "acme/repo-a");
    const repoB = makeFixtureRepo(root, "repo-b", "acme/repo-b");
    writeRegistration(queueRoot, "acme/repo-a", {
      primary: repoA.primary,
      remoteUrl: "https://github.com/acme/repo-a.git",
    });
    writeRegistration(queueRoot, "acme/repo-b", {
      primary: repoB.primary,
      remoteUrl: "https://github.com/acme/repo-b.git",
    });

    const filesA = (
      await readRepoDependencyFilesAtRef({
        repoDir: repoA.primary,
        ref: "origin/main",
        run: nodeProcessRunner,
      })
    ).files;
    const filesB = (
      await readRepoDependencyFilesAtRef({
        repoDir: repoB.primary,
        ref: "origin/main",
        run: nodeProcessRunner,
      })
    ).files;

    const now = 1_796_650_000;
    const reportA: DepReportRecord = {
      id: "acme_repo-a:rep1",
      status: "pending",
      created: now - 10,
      files: filesA,
      updates: [
        { packageFile: "package.json", depName: "foo", currentValue: "1.0.0", newValue: "1.1.0" },
      ],
      lookup: "renovate",
    };
    const reportB: DepReportRecord = {
      id: "acme_repo-b:rep2",
      status: "pending",
      created: now - 5,
      files: filesB,
      updates: [
        { packageFile: "package.json", depName: "foo", currentValue: "1.0.0", newValue: "1.2.0" },
      ],
      lookup: "renovate",
    };

    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState({ repo: "acme_repo-a", holding: true, report: reportA }, now);
      store.saveRepoState({ repo: "acme_repo-b", holding: false, report: reportB }, now);
    } finally {
      store.close();
    }

    const updatedPkg = `${JSON.stringify({ name: "repo-a", version: "1.0.0", dependencies: { foo: "1.1.0" } }, null, 2)}\n`;
    const patchText = [
      "diff --git a/package.json b/package.json",
      "--- a/package.json",
      "+++ b/package.json",
      "@@ -2,5 +2,5 @@",
      '   "name": "repo-a",',
      '   "version": "1.0.0",',
      '   "dependencies": {',
      '-    "foo": "1.0.0"',
      '+    "foo": "1.1.0"',
      "   }",
      " }",
      "",
    ].join("\n");

    const shipDeps = makeShipDeps(queueRoot, repoA.bare);
    const res = await runDueDepAutoUpdates({
      queueRoot,
      nowEpochSec: () => now,
      maxActiveAutoUpdates: 1,
      shipDeps,
      runPrepare: async ({ bundleDir }) => {
        NodeFS.mkdirSync(bundleDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(bundleDir, "changes.patch"), patchText);
        const expectedSha = await import("node:crypto").then((c) =>
          c.createHash("sha256").update(updatedPkg).digest("hex"),
        );
        return {
          base: repoA.head,
          files: { "package.json": expectedSha },
          patch: "changes.patch",
          updates: [],
        };
      },
      launchWorker: () => {
        throw new Error("simulated worker launch failure");
      },
    });

    expect(res.submitted).toHaveLength(1);
    expect(res.failed[0]?.error).toContain("worker launch failed");
    const jobA = readJob(queueRoot, res.submitted[0]!.jobId);
    expect(jobA).not.toBeNull();
    expect(NodeFS.existsSync(jobA!.worktree)).toBe(true);

    const cancelled = cancelJob(shipDeps, jobA!.id);
    expect(cancelled.ok).toBe(true);

    const gateBeforeReject = evaluateDepsGate({
      queueRoot,
      repo: "acme_repo-a",
      jobId: "human-job-1",
      worktree: repoA.primary,
      files: filesA,
      nowEpochSec: () => now + 20,
    });
    expect(gateBeforeReject.reason).not.toContain("active_attempt");

    const nextSlot = await autoApproveDueDepReports({
      queueRoot,
      nowEpochSec: () => now + 20,
      maxActiveAutoUpdates: 1,
    });
    expect(nextSlot.approved).toHaveLength(1);
    expect(nextSlot.approved[0]).toMatch(/^acme_repo-b:/);

    const rescanA = await scanShipQueueDepsRepo(
      {
        queueRoot,
        nowEpochSec: () => now + 30,
        runRepoScan: async () => ({
          ...reportA,
          id: "acme_repo-a:rep1b",
          created: now + 30,
        }),
      },
      { repo: "acme_repo-a" },
    );
    expect(rescanA.ok).toBe(true);

    const rejected = await decideShipQueueDeps(
      {
        queueRoot,
        nowEpochSec: () => now + 35,
        requestOwnerApproval: async () => ({ ok: true, approvedBy: "human" }),
      },
      {
        reportId: "acme_repo-a:rep1b",
        decision: "reject",
        cwd: repoA.primary,
      },
    );
    expect(rejected.ok).toBe(true);
    const gateAfterReject = evaluateDepsGate({
      queueRoot,
      repo: "acme_repo-a",
      jobId: "human-job-1",
      worktree: repoA.primary,
      files: filesA,
      nowEpochSec: () => now + 40,
    });
    expect(gateAfterReject.allowed).toBe(true);
  });

  it("retries non-fast-forward direct pushes, falls back to PR on branch protection, recovers crash-after-direct-push, and keeps human body rules strict", async () => {
    expect(bodyProblem("Automated update")).toContain("Closes #N");
    expect(bodyProblem("Automated update", { requireIssue: false })).toBeNull();
    expect(bodyProblem("[no-issue]", { requireIssue: false })).toContain("[no-issue]");

    const root = mkTemp("sq-deps-direct-edge-");
    const queueRoot = NodePath.join(root, "queue");
    const repoA = makeFixtureRepo(root, "repo-a", "acme/repo-a");
    writeRegistration(queueRoot, "acme/repo-a", {
      primary: repoA.primary,
      remoteUrl: "https://github.com/acme/repo-a.git",
    });

    const filesA = (
      await readRepoDependencyFilesAtRef({
        repoDir: repoA.primary,
        ref: "origin/main",
        run: nodeProcessRunner,
      })
    ).files;
    const now = 1_796_650_000;
    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "acme_repo-a",
          holding: false,
          report: {
            id: "acme_repo-a:rep-ff",
            status: "pending",
            created: now - 10,
            files: filesA,
            updates: [
              {
                packageFile: "package.json",
                depName: "foo",
                currentValue: "1.0.0",
                newValue: "1.1.0",
              },
            ],
            lookup: "renovate",
          },
        },
        now,
      );
    } finally {
      store.close();
    }

    const updatedPkg = `${JSON.stringify({ name: "repo-a", version: "1.0.0", dependencies: { foo: "1.1.0" } }, null, 2)}\n`;
    const patchText = [
      "diff --git a/package.json b/package.json",
      "--- a/package.json",
      "+++ b/package.json",
      "@@ -2,5 +2,5 @@",
      '   "name": "repo-a",',
      '   "version": "1.0.0",',
      '   "dependencies": {',
      '-    "foo": "1.0.0"',
      '+    "foo": "1.1.0"',
      "   }",
      " }",
      "",
    ].join("\n");

    let prCreates = 0;
    let prMerges = 0;
    const shipDeps = makeShipDeps(queueRoot, repoA.bare, {
      onCreatePr: () => {
        prCreates += 1;
      },
      onMergePr: () => {
        prMerges += 1;
      },
    });
    const res = await runDueDepAutoUpdates({
      queueRoot,
      nowEpochSec: () => now,
      shipDeps,
      runPrepare: async ({ bundleDir }) => {
        NodeFS.mkdirSync(bundleDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(bundleDir, "changes.patch"), patchText);
        const expectedSha = await import("node:crypto").then((c) =>
          c.createHash("sha256").update(updatedPkg).digest("hex"),
        );
        return {
          base: repoA.head,
          files: { "package.json": expectedSha },
          patch: "changes.patch",
          updates: [],
        };
      },
      launchWorker: () => {},
    });
    expect(res.submitted).toHaveLength(1);
    const job = readJob(queueRoot, res.submitted[0]!.jobId)!;
    git(repoA.primary, ["remote", "set-url", "origin", repoA.bare]);
    git(job.worktree, ["remote", "set-url", "origin", repoA.bare]);

    // Simulate a concurrent push moving origin/main right after rebase, before direct push.
    const sideClone = NodePath.join(root, "side");
    git(root, ["clone", repoA.bare, sideClone]);
    git(sideClone, ["config", "user.email", "side@example.test"]);
    git(sideClone, ["config", "user.name", "Side"]);
    NodeFS.writeFileSync(NodePath.join(sideClone, "other.txt"), "hello\n");
    git(sideClone, ["add", "other.txt"]);
    git(sideClone, ["commit", "-m", "concurrent commit"]);
    let movedBaseOnce = false;
    const racingDeps: ShipQueueDeps = {
      ...shipDeps,
      run: async (input) => {
        if (
          !movedBaseOnce &&
          input.command === "git" &&
          input.args.includes("push") &&
          input.args.some((a) => a.endsWith(":refs/heads/main"))
        ) {
          movedBaseOnce = true;
          git(sideClone, ["push", "origin", "main"]);
        }
        return nodeProcessRunner(input);
      },
    };

    const firstTick = await runJob(racingDeps, job.id);
    expect(movedBaseOnce).toBe(true);
    expect(firstTick).toBe("blocked");
    expect(readJob(queueRoot, job.id)?.merge_retries).toBe(1);
    expect(prCreates).toBe(0);

    // Install a pre-receive hook simulating GitHub branch protection on refs/heads/main.
    const hookPath = NodePath.join(repoA.bare, "hooks", "pre-receive");
    NodeFS.writeFileSync(
      hookPath,
      [
        "#!/bin/sh",
        "while read oldrev newrev refname; do",
        '  if [ "$refname" = "refs/heads/main" ]; then',
        '    echo "error: GH006: Protected branch update failed for refs/heads/main." >&2',
        "    exit 1",
        "  fi",
        "done",
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    const secondTick = await runJob(shipDeps, job.id);
    expect(secondTick).toBe("ended");
    const afterFallback = readJob(queueRoot, job.id);
    expect(afterFallback?.state).toBe("done");
    expect(afterFallback?.pr).toBe(99);
    expect(prCreates).toBe(1);
    expect(prMerges).toBe(1);

    // Verify crash recovery when merge_exit === 0 with no PR (direct push landed before crash).
    const recoverJob = updateJob(queueRoot, job.id, {
      state: "running",
      ended_at: undefined,
      pr: undefined,
      merge_exit: 0,
    });
    expect(recoverJob.pr).toBeUndefined();
    const recoveredStep = await runJob(shipDeps, job.id);
    expect(recoveredStep).toBe("ended");
    expect(readJob(queueRoot, job.id)?.state).toBe("done");
    expect(prCreates).toBe(1);
  });
});
