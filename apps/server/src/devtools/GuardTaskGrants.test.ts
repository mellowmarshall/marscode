// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Tests broker-side scoped task/deploy grants, persisted job bindings, and job-bound once approvals.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  checkGuardGrant,
  notifyGuardJobMerged,
  requestGuardGrant,
  useGuardGrant,
} from "@t3tools/guard-protocol/client";
import {
  anchorGuardDeployChild,
  notifyGuardDeployDone,
  requestDeployApproval,
} from "@t3tools/guard-protocol/deploy-request";
import { canonicalProtectedDiffSha256 } from "@t3tools/guard-protocol/digests";
import { resolveGitRepoRoot, resolveSafeDirectoryScope } from "@t3tools/guard-protocol/task-grant";
import { createJob, updateJob } from "@t3tools/ship-queue/jobStore";
import { protectedDiffDigest } from "@t3tools/ship-queue/houseGate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  extractFleetTargetsFromJson,
  NO_TEST_DEPLOY_TARGET_SENTINEL,
  selectDeployGrantTargets,
} from "./GuardDeployTargets.ts";
import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { GuardJobBindings, SYSTEM_JOB_THREAD_ID } from "./GuardJobBindings.ts";
import {
  DEPLOY_ANCHORED_GRANT_MAX_TTL_MS,
  DEPLOY_PENDING_GRANT_TTL_MS,
  GuardTaskGrants,
} from "./GuardTaskGrants.ts";

const tmpDirs: string[] = [];
beforeEach(() => {
  vi.stubEnv("T3CODE_THREAD_ID", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const dir of tmpDirs.splice(0).toReversed()) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("GuardTaskGrants and broker consolidation", () => {
  it("authorizes multiple guarded CLIs under one 30m broker-side task grant and stops on revoke", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-task-grant-"));
    tmpDirs.push(dir);
    const socketPath = NodePath.join(dir, "guard.sock");
    let peerThread = "thread-deploy";
    const broker = new GuardGrantBroker({
      socketPath,
      auditLogPath: NodePath.join(dir, "audit.jsonl"),
      signingStateDir: NodePath.join(dir, "signing"),
      resolvePeerThreadId: async () => ({
        verified: true,
        peerPid: process.pid,
        threadId: peerThread,
      }),
    });
    const pendingIds: string[] = [];
    broker.subscribe((ev) => {
      if (ev.type === "pending_added") pendingIds.push(ev.request.requestId);
    });
    await broker.start("linux");
    try {
      const requested = await requestGuardGrant({
        guard: "task",
        command: ["marscode-guard", "task-grant", "example-org/example-app"],
        cwd: dir,
        refusal: "Multi-app deploy task",
        proposedReason: "Deploy web, worker, and mobile release",
        task: {
          repo: "example-org/example-app",
          capabilities: ["fly-deploy", "cloud-cli", "release-guard"],
          targets: ["app-web", "app-worker"],
          env: "test",
          summary: "Deploy example-app to test",
          ttlMs: 30 * 60_000,
        },
        wait: false,
        socketPath,
      });
      expect(requested.ok).toBe(true);
      expect(requested.queued).toBe(true);
      expect(pendingIds).toHaveLength(1);

      const resolved = broker.resolveRequest(pendingIds[0]!, {
        decision: "approve",
        scope: "task",
        reason: "approved multi-app deploy",
      });
      expect(resolved.found).toBe(true);
      expect(resolved.scope).toBe("task");
      expect(resolved.grantId).toMatch(/^t3t_/);

      // Matching fly-deploy and cloud-cli commands succeed with 0 new modals.
      const flyUse = await useGuardGrant({
        guard: "fly-deploy",
        command: ["fly", "deploy", "-a", "app-web"],
        cwd: dir,
        repo: "example-org/example-app",
        target: "app-web",
        socketPath,
      });
      expect(flyUse.ok).toBe(true);
      expect(flyUse.scope).toBe("task");

      const workerUse = await useGuardGrant({
        guard: "cloud-cli",
        command: ["doppler", "secrets", "set", "FOO=bar"],
        cwd: dir,
        repo: "example-org/example-app",
        target: "app-worker",
        socketPath,
      });
      expect(workerUse.ok).toBe(true);
      expect(workerUse.scope).toBe("task");

      // Unlisted target or different thread is refused.
      const wrongTarget = await checkGuardGrant({
        guard: "fly-deploy",
        command: ["fly", "deploy", "-a", "other-app"],
        cwd: dir,
        repo: "example-org/example-app",
        target: "other-app",
        socketPath,
      });
      expect(wrongTarget.ok).toBe(false);

      peerThread = "thread-other";
      const wrongThread = await checkGuardGrant({
        guard: "fly-deploy",
        command: ["fly", "deploy", "-a", "app-web"],
        cwd: dir,
        repo: "example-org/example-app",
        target: "app-web",
        socketPath,
      });
      expect(wrongThread.ok).toBe(false);

      // Revoking immediately terminates authorization.
      peerThread = "thread-deploy";
      expect(await broker.revokeGrant(resolved.grantId!)).toBe(true);
      const afterRevoke = await checkGuardGrant({
        guard: "fly-deploy",
        command: ["fly", "deploy", "-a", "app-web"],
        cwd: dir,
        repo: "example-org/example-app",
        target: "app-web",
        socketPath,
      });
      expect(afterRevoke.ok).toBe(false);
    } finally {
      await broker.close();
    }
  });

  it("keeps worker deploy grants inactive until anchored to the deploy child PID, blocks cross-repo siblings, and revokes on deploy_done", async () => {
    // Tree: worker (8000) -> deployChild (9001) -> flyCmd (9002), and siblingRepoB (8500)
    const tasks = new GuardTaskGrants({
      isPidDescendant: (peerPid, ancestorPid) =>
        (ancestorPid === 8000 && (peerPid === 9001 || peerPid === 9002 || peerPid === 8500)) ||
        (ancestorPid === 9001 && (peerPid === 9001 || peerPid === 9002)),
    });
    expect(
      tasks.registerDeployGrant({
        repo: "example-org/example-app",
        env: "test",
        approvedVia: "session:owner",
        reason: "missing anchor and worker",
      }),
    ).toBeNull();
    const pendingGrant = tasks.registerDeployGrant({
      repo: "example-org/example-app",
      env: "test",
      approvedVia: "session:owner",
      reason: "post-merge deploy approved",
      ownerWorkerPid: 8000,
    });
    expect(pendingGrant).not.toBeNull();
    expect(pendingGrant?.threadId).toBe("");
    // Inactive before deploy child spawns: worker, sibling repo B, deploy child, and agent thread all fail.
    expect(
      tasks.lookup({ guard: "fly-deploy", threadId: "thread-agent", peerPid: 8500 }),
    ).toBeNull();
    expect(tasks.lookup({ guard: "fly-deploy", threadId: "", peerPid: 8000 })).toBeNull();
    expect(tasks.lookup({ guard: "fly-deploy", threadId: "", peerPid: 9002 })).toBeNull();

    // Anchor to deploy child (9001): ONLY deploy child subtree matches; sibling repo B (8500) stays blocked!
    expect(
      tasks.anchorDeployChild({
        workerPid: 8000,
        childPid: 9001,
        repo: "example-org/example-app",
      }),
    ).toBe(1);
    expect(tasks.lookup({ guard: "fly-deploy", threadId: "", peerPid: 9002 })?.grantId).toBe(
      pendingGrant!.grantId,
    );
    expect(tasks.lookup({ guard: "fly-deploy", threadId: "", peerPid: 8500 })).toBeNull();
    expect(
      tasks.lookup({
        guard: "fly-deploy",
        repo: "example-org/example-app",
        threadId: "thread-agent",
        peerPid: 8500,
      }),
    ).toBeNull();

    // Revoking by ownerWorkerPid terminates access immediately.
    expect(tasks.revokeDeployForAnchor(8000, "example-org/example-app")).toBe(1);
    expect(tasks.lookup({ guard: "fly-deploy", threadId: "", peerPid: 9002 })).toBeNull();

    // Real Linux /proc/<childPid>/stat verification over live Unix socket: op=deploy_anchor + op=deploy_done.
    const dir = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-deploy-anchor-")),
    );
    tmpDirs.push(dir);
    const worktree = NodePath.join(dir, "wt");
    NodeFS.mkdirSync(worktree, { recursive: true });
    const runGitIn = (args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync("git", args, {
        cwd: worktree,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();
    runGitIn(["init", "-q", "-b", "main"]);
    NodeFS.writeFileSync(
      NodePath.join(worktree, ".tree-guard.conf"),
      "ship_repo=example-app\nship_deploy_test=scripts/deploy-test.sh\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(worktree, "fleet-shape.json"),
      JSON.stringify({
        apps: {
          "example-api-sandbox": { provider: "fly", environment: "sandbox", status: "integrated" },
          "example-api": { provider: "fly", environment: "production", status: "integrated" },
        },
      }),
    );
    runGitIn(["add", ".tree-guard.conf", "fleet-shape.json"]);
    runGitIn(["commit", "-q", "-m", "declare test deploy and fleet"]);
    const deploySha = runGitIn(["rev-parse", "HEAD"]);
    const socketPath = NodePath.join(dir, "guard.sock");
    const fixedIso = "2026-12-08T12:00:00.000Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(fixedIso));
    const job = createJob(
      dir,
      {
        repo: "example-org/example-app",
        primary: worktree,
        worktree,
        branch: "feat/deploy-anchor",
        base_branch: "main",
        remote: "origin",
        title: "deploy anchor",
        head_sha: deploySha,
      },
      "body\n",
      { now: () => fixedIso },
    );
    let trustedWorkerPid = process.pid;
    const peerState = { pid: process.pid, threadId: "thread-deploy-anchor" };
    const broker = new GuardGrantBroker({
      socketPath,
      auditLogPath: NodePath.join(dir, "audit.jsonl"),
      signingStateDir: NodePath.join(dir, "signing"),
      resolvePeerThreadId: async () => ({
        verified: true,
        peerPid: peerState.pid,
        threadId: peerState.threadId,
      }),
      queueWorkerTrust: {
        queueRoot: dir,
        isTrustedWorker: (pid) => pid === trustedWorkerPid,
        isTrustedSubmitter: () => true,
      },
    });
    const deployPendingIds: string[] = [];
    broker.subscribe((ev) => {
      if (ev.type === "pending_added") deployPendingIds.push(ev.request.requestId);
    });
    await broker.start("linux");
    const sleeper = NodeChildProcess.spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 15000)"],
      {
        stdio: "ignore",
      },
    );
    try {
      // Bind job as submitter, mark merged, then request & approve real post-merge deploy approval as trusted worker.
      const net = await import("node:net");
      await new Promise<void>((resolve, reject) => {
        const sock = net.createConnection(socketPath);
        sock.once("error", reject);
        sock.write(
          `${JSON.stringify({ v: 2, op: "bind_job", job_id: job.id, cwd: worktree, branch: "feat/deploy-anchor" })}\n`,
        );
        sock.once("data", () => {
          sock.destroy();
          resolve();
        });
      });
      updateJob(dir, job.id, { merge_exit: 0 });
      peerState.threadId = "";
      const deployReqPromise = requestDeployApproval({
        jobId: job.id,
        cwd: worktree,
        refusal: "Post-merge deploy",
        proposedReason: "Deploy example-app to test",
        deploy: {
          repo: "example-org/example-app",
          sha: deploySha,
          baseRef: "main",
          targets: { default: false, test: true, prod: false, postMergeTest: false },
          prodGuard: { allowed: true },
        },
        socketPath,
      });
      await vi.waitFor(() => expect(deployPendingIds).toHaveLength(1));
      const approvedDeploy = broker.resolveRequest(deployPendingIds[0]!, {
        decision: "approve",
        deployEnv: "test",
        reason: "live deploy",
      });
      expect(approvedDeploy.found).toBe(true);
      expect((await deployReqPromise).ok).toBe(true);

      // Untrusted non-worker PID is rejected on deploy_anchor.
      trustedWorkerPid = -1;
      const untrustedAnchor = await anchorGuardDeployChild({
        repo: "example-org/example-app",
        childPid: sleeper.pid!,
        socketPath,
      });
      expect(untrustedAnchor.ok).toBe(false);
      expect(untrustedAnchor.error).toContain("trusted ship-queue worker");

      // Trusted worker PID: unrelated PID (process.ppid) is rejected by /proc/<pid>/stat ppid check.
      trustedWorkerPid = process.pid;
      const badAnchor = await anchorGuardDeployChild({
        repo: "example-org/example-app",
        childPid: process.ppid,
        socketPath,
      });
      expect(badAnchor.ok).toBe(false);
      // Real spawned child PID passes /proc/<childPid>/stat ppid + startTicks check.
      const goodAnchor = await anchorGuardDeployChild({
        repo: "example-org/example-app",
        childPid: sleeper.pid!,
        socketPath,
      });
      expect(goodAnchor.ok).toBe(true);
      expect(goodAnchor.activated).toBe(1);

      // The test-env deploy grant exposes ONLY sandbox Fly apps in ActiveTaskGrant.targets, never prod.
      const activeGrants = await broker.listActiveGrants();
      expect(activeGrants).toHaveLength(1);
      expect(activeGrants[0]).toMatchObject({
        kind: "task_grant",
        env: "test",
        targets: ["example-api-sandbox"],
      });

      const done = await notifyGuardDeployDone({ repo: "example-org/example-app", socketPath });
      expect(done.ok).toBe(true);
      expect(done.revoked).toBe(1);
      expect(await broker.listActiveGrants()).toEqual([]);
    } finally {
      sleeper.kill("SIGKILL");
      await broker.close();
    }
  });

  it("refuses homedir and non-repo cwds for gh task grants and revokes worktree task grants on job_merged", async () => {
    expect(resolveGitRepoRoot(NodeOS.homedir())).toBe("");
    const dir = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-task-cwd-")),
    );
    tmpDirs.push(dir);
    const worktreeA = NodePath.join(dir, "wt-a");
    const worktreeB = NodePath.join(dir, "wt-b");
    NodeFS.mkdirSync(NodePath.join(worktreeA, ".git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(worktreeB, ".git"), { recursive: true });

    const tasks = new GuardTaskGrants();
    const stored = tasks.put({
      threadId: "thread-gh",
      cwd: dir,
      task: {
        repo: "example-org/example-app",
        capabilities: ["gh"],
        targets: [],
        summary: "gh task",
        ttlMs: 60_000,
      },
      reason: "test",
      approvedVia: "test",
    });
    expect(stored?.cwd).toBe("");
    expect(tasks.lookup({ guard: "gh", cwd: worktreeA, threadId: "thread-gh" })).toBeNull();

    const socketPath = NodePath.join(dir, "guard.sock");
    const workerPid = 9400;
    const peer = { threadId: "thread-gh", pid: process.pid };
    const broker = new GuardGrantBroker({
      socketPath,
      auditLogPath: NodePath.join(dir, "audit.jsonl"),
      signingStateDir: NodePath.join(dir, "signing"),
      resolvePeerThreadId: async () => ({
        verified: true,
        peerPid: peer.pid,
        threadId: peer.threadId,
      }),
      queueWorkerTrust: {
        queueRoot: dir,
        isTrustedWorker: (pid) => pid === workerPid,
        isTrustedSubmitter: () => true,
      },
    });
    const pendingIds: string[] = [];
    broker.subscribe((ev) => {
      if (ev.type === "pending_added") pendingIds.push(ev.request.requestId);
    });
    await broker.start("linux");
    try {
      const rejected = await requestGuardGrant({
        guard: "task",
        command: ["marscode-guard", "task-grant", "example-org/example-app"],
        cwd: dir,
        refusal: "gh task outside repo",
        task: {
          repo: "example-org/example-app",
          capabilities: ["gh"],
          targets: [],
          summary: "gh task",
          ttlMs: 60_000,
        },
        wait: false,
        socketPath,
      });
      expect(rejected.ok).toBe(false);
      expect(rejected.error).toContain("git repository");

      // Approve task grants in worktreeA and worktreeB, then merge worktreeA -> only worktreeA revokes.
      for (const wt of [worktreeA, worktreeB]) {
        const req = await requestGuardGrant({
          guard: "task",
          command: ["marscode-guard", "task-grant", "example-org/example-app"],
          cwd: wt,
          refusal: "worktree task",
          task: {
            repo: "example-org/example-app",
            capabilities: ["gh"],
            targets: [],
            summary: `gh task ${NodePath.basename(wt)}`,
            ttlMs: 60_000,
          },
          wait: false,
          socketPath,
        });
        expect(req.ok).toBe(true);
        broker.resolveRequest(pendingIds.at(-1)!, { decision: "approve", scope: "task" });
      }
      const clock = { now: () => "2026-12-08T12:00:00.000Z" };
      const job = createJob(
        dir,
        {
          repo: "example-org/example-app",
          primary: worktreeA,
          worktree: worktreeA,
          branch: "feat/wt-a",
          base_branch: "main",
          remote: "origin",
          title: "wt a",
          head_sha: "b".repeat(40),
        },
        "body\n",
        clock,
      );
      updateJob(dir, job.id, { merge_exit: 0, pr: 99 });

      peer.pid = workerPid;
      peer.threadId = "";
      const merged = await notifyGuardJobMerged({ jobId: job.id, pr: 99, socketPath });
      expect(merged.ok).toBe(true);
      expect(merged.revoked).toBeGreaterThanOrEqual(1);

      peer.pid = process.pid;
      peer.threadId = "thread-gh";
      const inMergedWt = await checkGuardGrant({
        guard: "gh",
        command: ["gh", "pr", "comment", "99"],
        cwd: worktreeA,
        repo: "example-org/example-app",
        socketPath,
      });
      expect(inMergedWt.ok).toBe(false);
      const inOtherWt = await checkGuardGrant({
        guard: "gh",
        command: ["gh", "pr", "comment", "100"],
        cwd: worktreeB,
        repo: "example-org/example-app",
        socketPath,
      });
      expect(inOtherWt.ok).toBe(true);
      // Repo-scoped `gh` grants must NOT match unresolved (repo-less) or cross-repo `gh` queries.
      const withoutRepo = await checkGuardGrant({
        guard: "gh",
        command: ["gh", "repo", "delete", "example-org/other-app"],
        cwd: worktreeB,
        socketPath,
      });
      expect(withoutRepo.ok).toBe(false);
      const otherRepo = await checkGuardGrant({
        guard: "gh",
        command: ["gh", "pr", "merge", "1", "-R", "example-org/other-app"],
        cwd: worktreeB,
        repo: "example-org/other-app",
        socketPath,
      });
      expect(otherRepo.ok).toBe(false);
    } finally {
      await broker.close();
    }
  });

  it("persists GuardJobBindings across restarts and supports system auto_deps bindings", () => {
    const dir = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-gjb-p-")),
    );
    tmpDirs.push(dir);
    const worktree = NodePath.join(dir, "wt");
    NodeFS.mkdirSync(worktree);
    const signingDir = NodePath.join(dir, "signing");
    const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    try {
      const clock = { now: () => new Date(nowMs).toISOString() };
      const job = createJob(
        dir,
        {
          repo: "example-org/example-repo",
          primary: worktree,
          worktree,
          branch: "deps/auto-1",
          base_branch: "main",
          remote: "origin",
          title: "chore(deps): update",
          head_sha: "a".repeat(40),
          auto_deps: true,
        },
        "body\n",
        clock,
      );
      const first = new GuardJobBindings({ signingStateDir: signingDir });
      expect(
        first.bindSystem(dir, { jobId: job.id, worktree, branch: "deps/auto-1" }, nowMs),
      ).toEqual({ ok: true });

      // Simulate server restart: a new GuardJobBindings instance reloads the persisted binding.
      const reloaded = new GuardJobBindings({ signingStateDir: signingDir });
      expect(reloaded.get(job.id, nowMs)?.threadId).toBe(SYSTEM_JOB_THREAD_ID);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves a job-bound once approval without deadlocking while still blocking generic preapprovals", async () => {
    const dir = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-job-once-")),
    );
    tmpDirs.push(dir);
    const worktree = NodePath.join(dir, "wt");
    NodeFS.mkdirSync(worktree);
    const socketPath = NodePath.join(dir, "guard.sock");
    const fixedIso = "2026-12-08T12:00:00.000Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(fixedIso));
    const nowClock = { now: () => fixedIso };
    const workerPid = 9300;
    const bundle = {
      repo: "example-org/example-repo",
      branch: "feat/once-job",
      pr_or_issue: "",
      gates: [{ gate_id: "no-review", reason: "whole-commit gate" }],
      protected_paths: ["PLAYBOOK.md"],
      protected_diff_sha256: canonicalProtectedDiffSha256("diff --git a/PLAYBOOK.md\n+rule"),
      body_sha256: "",
      commit_sha: "e".repeat(40),
    };
    const job = createJob(
      dir,
      {
        repo: "example-org/example-repo",
        primary: worktree,
        worktree,
        branch: "feat/once-job",
        base_branch: "main",
        remote: "origin",
        title: "once job",
        head_sha: "e".repeat(40),
        action_digest: protectedDiffDigest(bundle),
      },
      "body\n",
      nowClock,
    );
    const peer = { threadId: "thread-job", pid: 9301 };
    const broker = new GuardGrantBroker({
      socketPath,
      auditLogPath: NodePath.join(dir, "audit.jsonl"),
      signingStateDir: NodePath.join(dir, "signing"),
      resolvePeerThreadId: async () => ({
        verified: true,
        threadId: peer.threadId,
        peerPid: peer.pid,
      }),
      queueWorkerTrust: {
        queueRoot: dir,
        isTrustedWorker: (pid) => pid === workerPid,
        isTrustedSubmitter: () => true,
      },
    });
    const pendingIds: string[] = [];
    broker.subscribe((ev) => {
      if (ev.type === "pending_added") pendingIds.push(ev.request.requestId);
    });
    await broker.start("linux");
    try {
      const command = ["ship-queue", "submit", worktree, "feat/once-job"];
      // Bind job as submitter via socket op=bind_job.
      const net = await import("node:net");
      await new Promise<void>((resolve, reject) => {
        const sock = net.createConnection(socketPath);
        sock.once("error", reject);
        sock.write(
          `${JSON.stringify({ v: 2, op: "bind_job", job_id: job.id, cwd: worktree, branch: "feat/once-job" })}\n`,
        );
        sock.once("data", () => {
          sock.destroy();
          resolve();
        });
      });

      // Worker requests non-blocking approval for whole-commit (once-only) job.
      Object.assign(peer, { threadId: "", pid: workerPid });
      const queued = await requestGuardGrant({
        guard: "ship-queue",
        command,
        cwd: worktree,
        bundle,
        jobId: job.id,
        refusal: "whole-commit gate",
        wait: false,
        socketPath,
      });
      expect(queued.ok).toBe(true);
      expect(pendingIds).toHaveLength(1);

      // Owner approves once -> job-bound worker check & use now succeed!
      const resolved = broker.resolveRequest(pendingIds[0]!, {
        decision: "approve",
        scope: "once",
        reason: "approved once for this job",
      });
      expect(resolved.found).toBe(true);
      expect(resolved.scope).toBe("once");

      const checked = await checkGuardGrant({
        guard: "ship-queue",
        command,
        cwd: worktree,
        bundle,
        jobId: job.id,
        socketPath,
      });
      expect(checked.ok).toBe(true);

      const used = await useGuardGrant({
        guard: "ship-queue",
        command,
        cwd: worktree,
        bundle,
        jobId: job.id,
        socketPath,
      });
      expect(used.ok).toBe(true);

      // Consumed: a second check returns false.
      const afterUse = await checkGuardGrant({
        guard: "ship-queue",
        command,
        cwd: worktree,
        bundle,
        jobId: job.id,
        socketPath,
      });
      expect(afterUse.ok).toBe(false);
    } finally {
      await broker.close();
    }
  });

  it("scopes deploy grants by environment from fleet-shape.json and ties liveness to worker + anchor PID", () => {
    const fleet = extractFleetTargetsFromJson(
      JSON.stringify({
        apps: {
          "purposebot-api": { provider: "fly", environment: "production", status: "integrated" },
          "purposebot-api-sandbox": {
            provider: "fly",
            environment: "sandbox",
            status: "integrated",
          },
          "expapp-tunnel": { provider: "fly" },
          "expapp-tunnel-sbx": { provider: "fly" },
          "local-db": { provider: "compose", environment: "development" },
          "cf-site": { provider: "cloudflare", status: "integrated" },
        },
      }),
    );
    expect(fleet).toEqual({
      all: ["expapp-tunnel", "expapp-tunnel-sbx", "purposebot-api", "purposebot-api-sandbox"],
      test: ["expapp-tunnel-sbx", "purposebot-api-sandbox"],
    });
    expect(selectDeployGrantTargets(fleet, "test")).toEqual([
      "expapp-tunnel-sbx",
      "purposebot-api-sandbox",
    ]);
    expect(selectDeployGrantTargets(fleet, "prod")).toEqual(fleet!.all);
    expect(selectDeployGrantTargets(fleet, "both")).toEqual(fleet!.all);
    expect(selectDeployGrantTargets(fleet, "default")).toEqual(fleet!.all);

    // Prod-only Fly repo must fail closed for test (never wildcard []).
    const prodOnly = extractFleetTargetsFromJson(
      JSON.stringify({
        apps: { "only-prod": { provider: "fly", environment: "production" } },
      }),
    );
    expect(selectDeployGrantTargets(prodOnly, "test")).toEqual([NO_TEST_DEPLOY_TARGET_SENTINEL]);

    // Non-Fly repo returns undefined -> [] (keeps repo-scoped grants working for Cloudflare/local repos).
    expect(
      extractFleetTargetsFromJson(
        JSON.stringify({ apps: { site: { provider: "cloudflare", status: "integrated" } } }),
      ),
    ).toBeUndefined();
    expect(selectDeployGrantTargets(undefined, "default")).toEqual([]);

    // Canonical FLEET_SHAPE_SCHEMA providers.* with non-literal Fly provider key isolates test vs prod.
    const canonicalProvidersFleet = extractFleetTargetsFromJson(
      JSON.stringify({
        apps: {
          api: {
            provider: "fly-eu",
            environment: "production",
            paths: { config: ["apps/api/fly.toml"] },
          },
          "api-staging": {
            provider: "fly-eu",
            environment: "staging",
            paths: { config: ["apps/api/fly.staging.toml"] },
          },
        },
        providers: {
          "fly-eu": {
            kind: "fly",
            why: "EU Fly apps",
            apps: {
              "acme-eu-api": { config: "apps/api/fly.toml", machines: [], volumes: [] },
              "acme-eu-preview": { config: "apps/api/fly.staging.toml", machines: [], volumes: [] },
              "acme-eu-worker-sbx": { machines: [], volumes: [] },
            },
          },
          vault: {
            kind: "doppler",
            why: "Secrets",
            project: "acme",
            configs: {},
          },
        },
      }),
    );
    expect(canonicalProvidersFleet).toEqual({
      all: ["acme-eu-api", "acme-eu-preview", "acme-eu-worker-sbx"],
      test: ["acme-eu-preview", "acme-eu-worker-sbx"],
    });
    expect(selectDeployGrantTargets(canonicalProvidersFleet, "test")).toEqual([
      "acme-eu-preview",
      "acme-eu-worker-sbx",
    ]);
    expect(selectDeployGrantTargets(canonicalProvidersFleet, "prod")).toEqual([
      "acme-eu-api",
      "acme-eu-preview",
      "acme-eu-worker-sbx",
    ]);

    const alive = new Set<number>([8000, 9001, 9002, 9101, 9102]);
    const tasks = new GuardTaskGrants({
      isPidDescendant: (peerPid, ancestorPid) =>
        (ancestorPid === 8000 && (peerPid === 9001 || peerPid === 9101)) ||
        (ancestorPid === 9001 && (peerPid === 9001 || peerPid === 9002)) ||
        (ancestorPid === 9101 && (peerPid === 9101 || peerPid === 9102)),
      isPidAlive: (pid) => alive.has(pid),
    });
    const t0 = Date.parse("2026-12-09T12:00:00.000Z");

    // 1. Ordinary agent task grant remains strictly capped at 30m even if caller requests 4h.
    const agentGrant = tasks.put({
      threadId: "thread-agent",
      task: {
        repo: "example-org/example-app",
        capabilities: ["fly-deploy"],
        targets: ["purposebot-api-sandbox"],
        summary: "agent task",
        ttlMs: DEPLOY_ANCHORED_GRANT_MAX_TTL_MS,
      },
      reason: "test cap",
      approvedVia: "owner",
      nowIso: new Date(t0).toISOString(),
    });
    expect(agentGrant).not.toBeNull();
    expect(agentGrant!.expiresAtMs - t0).toBe(30 * 60 * 1000);
    tasks.revoke(agentGrant!.grantId);

    // 2. Unanchored deploy grant expires after 10m if never anchored.
    const stalePending = tasks.registerDeployGrant({
      repo: "example-org/example-app",
      env: "test",
      targets: ["purposebot-api-sandbox"],
      approvedVia: "owner",
      reason: "test deploy",
      ownerWorkerPid: 8000,
      nowIso: new Date(t0).toISOString(),
    });
    expect(stalePending).not.toBeNull();
    expect(stalePending!.expiresAtMs - t0).toBe(DEPLOY_PENDING_GRANT_TTL_MS);
    expect(
      tasks.anchorDeployChild({
        workerPid: 8000,
        childPid: 9001,
        repo: "example-org/example-app",
        nowMs: t0 + DEPLOY_PENDING_GRANT_TTL_MS + 1_000,
      }),
    ).toBe(0);

    // 3. Anchoring within 10m extends up to 4h, enforces Fly target allowlist, allows gh/cloud-cli, and dies when anchor/worker dies.
    const grant = tasks.registerDeployGrant({
      repo: "example-org/example-app",
      env: "test",
      targets: ["purposebot-api-sandbox"],
      approvedVia: "owner",
      reason: "test deploy",
      ownerWorkerPid: 8000,
      nowIso: new Date(t0).toISOString(),
    });
    expect(grant).not.toBeNull();
    expect(
      tasks.anchorDeployChild({
        workerPid: 8000,
        childPid: 9001,
        repo: "example-org/example-app",
        nowMs: t0 + 5_000,
      }),
    ).toBe(1);
    expect(grant!.expiresAtMs).toBe(t0 + DEPLOY_ANCHORED_GRANT_MAX_TTL_MS);

    // Valid at +90m (past the old 30m cap) for sandbox app, denied for prod app or missing target, allowed for gh.
    const at90m = t0 + 90 * 60 * 1000;
    expect(
      tasks.lookup({
        guard: "fly-deploy",
        repo: "example-org/example-app",
        target: "purposebot-api-sandbox",
        threadId: "",
        peerPid: 9002,
        nowMs: at90m,
      })?.grantId,
    ).toBe(grant!.grantId);
    expect(
      tasks.lookup({
        guard: "fly-deploy",
        repo: "example-org/example-app",
        target: "purposebot-api",
        threadId: "",
        peerPid: 9002,
        nowMs: at90m,
      }),
    ).toBeNull();
    expect(
      tasks.lookup({
        guard: "fly-deploy",
        repo: "example-org/example-app",
        threadId: "",
        peerPid: 9002,
        nowMs: at90m,
      }),
    ).toBeNull();
    expect(
      tasks.lookup({
        guard: "gh",
        repo: "example-org/example-app",
        threadId: "",
        peerPid: 9002,
        nowMs: at90m,
      })?.grantId,
    ).toBe(grant!.grantId);

    // Phase 1 child exits -> lookup fails immediately, while phase 2 re-anchoring still succeeds while worker 8000 is alive (capped at createdAt + 4h).
    alive.delete(9001);
    expect(
      tasks.lookup({
        guard: "fly-deploy",
        repo: "example-org/example-app",
        target: "purposebot-api-sandbox",
        threadId: "",
        peerPid: 9002,
        nowMs: at90m + 1_000,
      }),
    ).toBeNull();
    expect(
      tasks.anchorDeployChild({
        workerPid: 8000,
        childPid: 9101,
        repo: "example-org/example-app",
        nowMs: at90m + 2_000,
      }),
    ).toBe(1);
    expect(grant!.expiresAtMs).toBe(t0 + DEPLOY_ANCHORED_GRANT_MAX_TTL_MS);
    expect(
      tasks.lookup({
        guard: "fly-deploy",
        repo: "example-org/example-app",
        target: "purposebot-api-sandbox",
        threadId: "",
        peerPid: 9102,
        nowMs: at90m + 3_000,
      })?.grantId,
    ).toBe(grant!.grantId);

    // Worker SIGKILL -> grant immediately pruned and lookup denied.
    alive.delete(8000);
    expect(
      tasks.lookup({
        guard: "fly-deploy",
        repo: "example-org/example-app",
        target: "purposebot-api-sandbox",
        threadId: "",
        peerPid: 9102,
        nowMs: at90m + 4_000,
      }),
    ).toBeNull();
    expect(tasks.size).toBe(0);
  });

  it("makes task-grant requests idempotent when covered and allows safe non-git directory upgrades without sibling leakage", async () => {
    const dir = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "guard-idempotent-")),
    );
    tmpDirs.push(dir);
    expect(resolveSafeDirectoryScope("/")).toBe("");
    expect(resolveSafeDirectoryScope(NodeOS.homedir())).toBe("");
    expect(resolveSafeDirectoryScope(NodeOS.tmpdir())).toBe("");
    expect(resolveSafeDirectoryScope("/private/tmp")).toBe("");
    expect(resolveSafeDirectoryScope("/data")).toBe("");
    expect(resolveSafeDirectoryScope("/data/Dev")).toBe("");
    expect(resolveSafeDirectoryScope("/opt")).toBe("");
    expect(resolveSafeDirectoryScope(NodePath.join(NodeOS.homedir(), "Dev"))).toBe("");

    const scratchA = NodePath.join(dir, "expo-init-a");
    const scratchB = NodePath.join(dir, "expo-init-b");
    const scratchExplicit = NodePath.join(dir, "expo-explicit");
    const nestedGitInScratchA = NodePath.join(scratchA, "nested-repo");
    const nestedGitInExplicit = NodePath.join(scratchExplicit, "nested-repo");
    NodeFS.mkdirSync(scratchA, { recursive: true });
    NodeFS.mkdirSync(scratchB, { recursive: true });
    NodeFS.mkdirSync(scratchExplicit, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(nestedGitInScratchA, ".git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(nestedGitInExplicit, ".git"), { recursive: true });
    expect(resolveSafeDirectoryScope(scratchA)).toBe(scratchA);

    const ttlTasks = new GuardTaskGrants();
    const baseNow = Date.UTC(2026, 11, 11, 12, 0, 0);
    const shortGrant = ttlTasks.put({
      threadId: "thread-ttl",
      cwd: scratchA,
      scopeDir: scratchA,
      worktreeScoped: true,
      task: {
        repo: "example-org/app",
        capabilities: ["release-guard"],
        targets: [],
        summary: "short remaining ttl",
        ttlMs: 30 * 60_000,
      },
      reason: "test remaining ttl threshold",
      approvedVia: "test",
      nowIso: new Date(baseNow).toISOString(),
    });
    expect(shortGrant).not.toBeNull();
    expect(
      ttlTasks.findCoveringGrant({
        threadId: "thread-ttl",
        cwd: scratchA,
        nowMs: baseNow + 29 * 60_000 + 30_000,
        task: {
          repo: "example-org/app",
          capabilities: ["release-guard"],
          targets: [],
          summary: "renew",
          ttlMs: 30 * 60_000,
        },
      }),
    ).toBeNull();
    expect(
      ttlTasks.findCoveringGrant({
        threadId: "thread-ttl",
        cwd: scratchA,
        nowMs: baseNow + 10 * 60_000,
        task: {
          repo: "example-org/app",
          capabilities: ["release-guard"],
          targets: [],
          summary: "reuse",
          ttlMs: 30 * 60_000,
        },
      })?.grantId,
    ).toBe(shortGrant!.grantId);

    const repoDir = NodePath.join(dir, "repo");
    NodeFS.mkdirSync(NodePath.join(repoDir, ".git"), { recursive: true });

    const socketPath = NodePath.join(dir, "guard.sock");
    const broker = new GuardGrantBroker({
      socketPath,
      auditLogPath: NodePath.join(dir, "audit.jsonl"),
      signingStateDir: NodePath.join(dir, "signing"),
      resolvePeerThreadId: async () => ({
        verified: true,
        peerPid: process.pid,
        threadId: "thread-det",
      }),
    });
    const pendingIds: string[] = [];
    const pendingWaiters: Array<() => void> = [];
    const waitForPendingCount = (count: number): Promise<void> =>
      pendingIds.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const check = () => {
              if (pendingIds.length >= count) resolve();
              else pendingWaiters.push(check);
            };
            pendingWaiters.push(check);
          });
    broker.subscribe((ev) => {
      if (ev.type === "pending_added") {
        pendingIds.push(ev.request.requestId);
        for (const wake of pendingWaiters.splice(0)) wake();
      }
    });
    await broker.start("linux");

    try {
      const first = await requestGuardGrant({
        guard: "task",
        command: ["marscode-guard", "task-grant", "example-org/app"],
        cwd: repoDir,
        refusal: "Deploy preset grant",
        proposedReason: "Deploy web and mobile release",
        task: {
          repo: "example-org/app",
          capabilities: ["cloud-cli", "fly-deploy", "gh", "release-guard"],
          targets: [],
          env: "test",
          summary: "Deploy example-org/app",
          ttlMs: 30 * 60_000,
        },
        wait: false,
        socketPath,
      });
      expect(first.ok).toBe(true);
      expect(pendingIds).toHaveLength(1);
      const approved = broker.resolveRequest(pendingIds[0]!, {
        decision: "approve",
        scope: "task",
        reason: "approved once",
      });
      expect(approved.found).toBe(true);

      const repeatSubset = await requestGuardGrant({
        guard: "task",
        command: ["marscode-guard", "task-grant", "example-org/app"],
        cwd: repoDir,
        refusal: "Repeat subset request",
        proposedReason: "Retry deploy release step",
        task: {
          repo: "example-org/app",
          capabilities: ["fly-deploy", "release-guard"],
          targets: ["app-web"],
          env: "test",
          summary: "Subset deploy",
          ttlMs: 30 * 60_000,
        },
        wait: true,
        socketPath,
      });
      expect(repeatSubset.ok).toBe(true);
      expect(repeatSubset.alreadyApproved).toBe(true);
      expect(repeatSubset.grantId).toBe(approved.grantId);
      expect(pendingIds).toHaveLength(1);

      const scratchReqPromise = requestGuardGrant({
        guard: "release-guard",
        command: ["eas", "project:init", "--non-interactive"],
        cwd: scratchA,
        refusal: "eas project:init requires owner approval",
        proposedReason: "Initialize mobile project in scratch directory",
        wait: true,
        socketPath,
      });
      await waitForPendingCount(2);
      expect(pendingIds).toHaveLength(2);
      const scratchPending = broker.listPending().find((p) => p.requestId === pendingIds[1]);
      expect(scratchPending?.taskUpgradeEligible).toBe(true);
      const scratchResolved = broker.resolveRequest(pendingIds[1]!, {
        decision: "approve",
        scope: "task",
        reason: "approve scratch dir for 30m",
      });
      expect(scratchResolved.scope).toBe("task");
      expect((await scratchReqPromise).ok).toBe(true);

      const retrySameScratch = await checkGuardGrant({
        guard: "release-guard",
        command: ["eas", "update", "--branch", "production"],
        cwd: scratchA,
        socketPath,
      });
      expect(retrySameScratch.ok).toBe(true);
      expect(retrySameScratch.scope).toBe("task");

      const siblingScratch = await checkGuardGrant({
        guard: "release-guard",
        command: ["eas", "update", "--branch", "production"],
        cwd: scratchB,
        socketPath,
      });
      expect(siblingScratch.ok).toBe(false);

      const nestedGitFromScratchA = await checkGuardGrant({
        guard: "release-guard",
        command: ["eas", "update", "--branch", "production"],
        cwd: nestedGitInScratchA,
        socketPath,
      });
      expect(nestedGitFromScratchA.ok).toBe(false);

      const unsafeExplicitTask = await requestGuardGrant({
        guard: "task",
        command: ["marscode-guard", "task-grant", "tmp"],
        cwd: NodeOS.tmpdir(),
        refusal: "Unsafe broad dir",
        proposedReason: "Attempt task grant from tmp root",
        task: {
          repo: "example-org/app",
          capabilities: ["cloud-cli", "fly-deploy", "release-guard"],
          targets: [],
          summary: "Unsafe tmp deploy",
          ttlMs: 30 * 60_000,
        },
        wait: true,
        socketPath,
      });
      expect(unsafeExplicitTask.ok).toBe(false);
      expect(unsafeExplicitTask.error).toContain("dedicated working directory");

      const explicitScratchReq = await requestGuardGrant({
        guard: "task",
        command: ["marscode-guard", "task-grant", "expo-explicit"],
        cwd: scratchExplicit,
        refusal: "Scratch deploy preset",
        proposedReason: "Provision mobile release in scratch dir",
        task: {
          repo: "expo-explicit",
          capabilities: ["cloud-cli", "fly-deploy", "release-guard"],
          targets: [],
          summary: "Scratch deploy",
          ttlMs: 30 * 60_000,
        },
        wait: false,
        socketPath,
      });
      expect(explicitScratchReq.ok).toBe(true);
      expect(pendingIds).toHaveLength(3);
      const explicitScratchResolved = broker.resolveRequest(pendingIds[2]!, {
        decision: "approve",
        scope: "task",
        reason: "approve explicit scratch preset",
      });
      expect(explicitScratchResolved.scope).toBe("task");

      const explicitScratchMatch = await checkGuardGrant({
        guard: "release-guard",
        command: ["eas", "project:init", "--non-interactive"],
        cwd: scratchExplicit,
        socketPath,
      });
      expect(explicitScratchMatch.ok).toBe(true);
      expect(explicitScratchMatch.scope).toBe("task");

      const explicitScratchSibling = await checkGuardGrant({
        guard: "release-guard",
        command: ["eas", "project:init", "--non-interactive"],
        cwd: scratchB,
        socketPath,
      });
      expect(explicitScratchSibling.ok).toBe(false);

      const explicitScratchNestedGit = await checkGuardGrant({
        guard: "release-guard",
        command: ["eas", "project:init", "--non-interactive"],
        cwd: nestedGitInExplicit,
        socketPath,
      });
      expect(explicitScratchNestedGit.ok).toBe(false);

      const ghInScratch = await requestGuardGrant({
        guard: "gh",
        command: ["gh", "pr", "comment", "1", "--body", "hi"],
        cwd: scratchA,
        refusal: "gh blocked",
        proposedReason: "test gh non-git upgrade restriction",
        wait: false,
        socketPath,
      });
      expect(ghInScratch.ok).toBe(true);
      const ghPending = broker.listPending().find((p) => p.requestId === pendingIds[3]);
      expect(ghPending?.taskUpgradeEligible).toBeUndefined();
    } finally {
      await broker.close();
    }
  });
});
