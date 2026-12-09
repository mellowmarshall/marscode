// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Tests broker-side scoped task/deploy grants, persisted job bindings, and job-bound once approvals.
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
import { createJob, updateJob } from "@t3tools/ship-queue/jobStore";
import { protectedDiffDigest } from "@t3tools/ship-queue/houseGate";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { GuardJobBindings, SYSTEM_JOB_THREAD_ID } from "./GuardJobBindings.ts";
import { GuardTaskGrants, resolveGitRepoRoot } from "./GuardTaskGrants.ts";

const tmpDirs: string[] = [];
afterEach(() => {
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
        head_sha: "c".repeat(40),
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
          sha: "c".repeat(40),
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
        socketPath,
      });
      expect(inMergedWt.ok).toBe(false);
      const inOtherWt = await checkGuardGrant({
        guard: "gh",
        command: ["gh", "pr", "comment", "100"],
        cwd: worktreeB,
        socketPath,
      });
      expect(inOtherWt.ok).toBe(true);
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
});
