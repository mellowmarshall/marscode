// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Tests broker-side scoped task/deploy grants, persisted job bindings, and job-bound once approvals.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  checkGuardGrant,
  notifyGuardDeployDone,
  requestGuardGrant,
  useGuardGrant,
} from "@t3tools/guard-protocol/client";
import { canonicalProtectedDiffSha256 } from "@t3tools/guard-protocol/digests";
import { createJob } from "@t3tools/ship-queue/jobStore";
import { protectedDiffDigest } from "@t3tools/ship-queue/houseGate";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { GuardJobBindings, SYSTEM_JOB_THREAD_ID } from "./GuardJobBindings.ts";
import { GuardTaskGrants } from "./GuardTaskGrants.ts";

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

  it("matches deploy descendant PIDs only (never threadId), requires anchorPid, and revokes on deploy_done", async () => {
    const tasks = new GuardTaskGrants({
      isPidDescendant: (peerPid, ancestorPid) => peerPid === 9001 && ancestorPid === 8000,
    });
    expect(
      tasks.registerDeployGrant({
        repo: "example-org/example-app",
        env: "test",
        approvedVia: "session:owner",
        reason: "missing anchor",
      }),
    ).toBeNull();
    const grant = tasks.registerDeployGrant({
      repo: "example-org/example-app",
      env: "test",
      approvedVia: "session:owner",
      reason: "deploy approved",
      anchorPid: 8000,
    });
    expect(grant).not.toBeNull();
    expect(grant?.threadId).toBe("");
    // Agent threadId without a verified descendant PID NEVER matches a deploy grant.
    expect(
      tasks.lookup({
        guard: "fly-deploy",
        repo: "example-org/example-app",
        threadId: "thread-agent",
        peerPid: 9002,
      }),
    ).toBeNull();
    // Descendant PID of anchorPid DOES match.
    expect(
      tasks.lookup({
        guard: "fly-deploy",
        threadId: "",
        peerPid: 9001,
      })?.grantId,
    ).toBe(grant!.grantId);
    // Revoking by anchorPid terminates access immediately.
    expect(tasks.revokeDeployForAnchor(8000, "example-org/example-app")).toBe(1);
    expect(
      tasks.lookup({
        guard: "fly-deploy",
        threadId: "",
        peerPid: 9001,
      }),
    ).toBeNull();

    // Live socket op=deploy_done revokes a registered deploy grant for peerPid.
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-deploy-done-"));
    tmpDirs.push(dir);
    const socketPath = NodePath.join(dir, "guard.sock");
    const broker = new GuardGrantBroker({
      socketPath,
      auditLogPath: NodePath.join(dir, "audit.jsonl"),
      signingStateDir: NodePath.join(dir, "signing"),
      resolvePeerThreadId: async () => ({
        verified: true,
        peerPid: process.pid,
        threadId: "",
      }),
    });
    await broker.start("linux");
    try {
      const reg = broker.registerDeployTaskGrant({
        repo: "example-org/example-app",
        env: "test",
        approvedVia: "session:owner",
        reason: "live deploy",
        anchorPid: process.pid,
      });
      expect(reg).not.toBeNull();
      expect((await broker.listActiveGrants()).some((g) => g.grantId === reg!.grantId)).toBe(true);
      const done = await notifyGuardDeployDone({ repo: "example-org/example-app", socketPath });
      expect(done.ok).toBe(true);
      expect(done.revoked).toBe(1);
      expect((await broker.listActiveGrants()).some((g) => g.grantId === reg!.grantId)).toBe(false);
    } finally {
      await broker.close();
    }
  });

  it("refuses non-repo cwds for gh task grants and never infers repo from parent directories", async () => {
    const dir = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-task-cwd-")),
    );
    tmpDirs.push(dir);
    const otherRepo = NodePath.join(dir, "other-repo");
    NodeFS.mkdirSync(NodePath.join(otherRepo, ".git"), { recursive: true });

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
    // Must not match a gh query in a child repo when grant cwd was outside a git repo.
    expect(
      tasks.lookup({
        guard: "gh",
        cwd: otherRepo,
        threadId: "thread-gh",
      }),
    ).toBeNull();

    const socketPath = NodePath.join(dir, "guard.sock");
    const broker = new GuardGrantBroker({
      socketPath,
      auditLogPath: NodePath.join(dir, "audit.jsonl"),
      signingStateDir: NodePath.join(dir, "signing"),
      resolvePeerThreadId: async () => ({
        verified: true,
        peerPid: process.pid,
        threadId: "thread-gh",
      }),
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
