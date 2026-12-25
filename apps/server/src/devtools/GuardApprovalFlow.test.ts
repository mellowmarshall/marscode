// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- End to end without the live app: real broker on a temp socket, driven by the real host-guards hook/shim entry, the real marscode-guard CLI, and the real ship-queue guard client.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { canonicalProtectedDiffSha256 } from "@t3tools/guard-protocol/digests";
import { verifyDeployApproval } from "@t3tools/guard-protocol/deploy-approval";
import { requestDeployApproval } from "@t3tools/guard-protocol/deploy-request";
import { runGuardCli } from "@t3tools/guard-protocol/cli";
import {
  bindGuardJob,
  identifyGuardThread,
  notifyGuardJobMerged,
  requestGuardGrant,
  useGuardGrant,
} from "@t3tools/guard-protocol/client";
import { runHostGuardCli } from "@t3tools/host-guards/cli";
import {
  houseStages,
  makeGuardProtocolGuard,
  protectedDiffDigest,
  shipOverrideCommand,
} from "@t3tools/ship-queue/houseGate";
import { defaultDeps, runShipQueueCli } from "@t3tools/ship-queue/cli";
import { writeRepoDeployState } from "@t3tools/ship-queue/deployState";
import { createJob, readJob, readLog, updateJob } from "@t3tools/ship-queue/jobStore";
import type { ShipForge } from "@t3tools/ship-queue/types";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { GuardGrantBroker, type GuardThreadNotice } from "./GuardGrantBroker.ts";
import { resolveAuthoritativeDeploySpec } from "./GuardDeployProtocol.ts";

const cleanups: Array<() => Promise<void> | void> = [];
/** Job freshness is checked against Date, so job tests pin it to one epoch. */
const FIXED_NOW = Date.parse("2026-11-27T12:00:00.000Z");
function freezeDate(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_NOW);
}

afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0).toReversed()) await fn();
});

function tempDir(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  NodeFS.chmodSync(dir, 0o700);
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setProcessEnv(vars: Record<string, string>): void {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  cleanups.push(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function git(cwd: string, args: ReadonlyArray<string>): void {
  const res = NodeChildProcess.spawnSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    },
  );
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
}

const unusedForge: ShipForge = {
  repoVisibility: async () => "private",
  findOpenPullRequest: async () => null,
  createPullRequest: async () => {
    throw new Error("not used");
  },
  isPullRequestMerged: async () => false,
  mergePullRequest: async () => ({ exitCode: 1, message: "not used" }),
};

describe("owner approval flows against a real broker", () => {
  it("one plan approval covers listed gh commands via the real CLI, hook, and shim; the hook env plan asks once and wakes the thread", async () => {
    const dir = tempDir("guard-flow-");
    const socketPath = NodePath.join(dir, "guard.sock");
    const notices: GuardThreadNotice[] = [];
    const pendingWaiters: Array<(id: string) => void> = [];
    const broker = new GuardGrantBroker({
      socketPath,
      signingStateDir: dir,
      resolvePeerThreadId: async () => ({ verified: true, threadId: "thread-a", peerPid: 4300 }),
      notifyThread: (n) => notices.push(n),
    });
    broker.subscribe((ev) => {
      if (ev.type === "pending_added")
        for (const w of pendingWaiters.splice(0)) w(ev.request.requestId);
    });
    await broker.start("linux");
    cleanups.push(() => broker.close());
    const nextPending = () => new Promise<string>((resolve) => pendingWaiters.push(resolve));

    const configPath = NodePath.join(dir, "host-guards.json");
    NodeFS.writeFileSync(
      configPath,
      JSON.stringify({
        orgs: ["example-org"],
        sourceRoot: NodePath.join(dir, "src"),
        dataRoot: NodePath.join(dir, "data"),
        stateDir: NodePath.join(dir, "state"),
        queueRoot: NodePath.join(dir, "queue"),
        realGh: "/bin/false",
      }),
    );
    const work = NodePath.join(dir, "work");
    NodeFS.mkdirSync(work);
    const agentEnv = { T3CODE_THREAD_ID: "thread-a", PATH: process.env.PATH ?? "" };
    const errors: string[] = [];
    const hostGuard = (argv: ReadonlyArray<string>, env: NodeJS.ProcessEnv, stdin?: string) =>
      runHostGuardCli(argv, {
        cwd: work,
        env,
        ...(stdin === undefined ? {} : { stdin }),
        configPath,
        socketPath,
        allowTestOverride: true,
        allowEnvThreadId: true,
        testMode: true,
        out: () => {},
        err: (t) => errors.push(t),
      });
    const hook = (command: string, env: NodeJS.ProcessEnv = agentEnv) =>
      hostGuard(
        ["hook"],
        env,
        JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: work }),
      );
    const shim = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = agentEnv) =>
      hostGuard(["gh-check", "--cwd", work, ...args], env);

    // 1. `marscode-guard override --plan`: one modal for two owner-only commands.
    const edit = ["repo", "edit", "example-org/example-repo", "--description", "new words"];
    const rename = ["repo", "rename", "example-repo-next", "-R", "example-org/example-repo"];
    const planFile = NodePath.join(dir, "plan.json");
    NodeFS.writeFileSync(
      planFile,
      JSON.stringify({
        reason: "owner asked for a new name and description",
        commands: [
          ["gh", ...edit],
          ["gh", ...rename],
        ],
      }),
    );
    setProcessEnv({
      HOST_GUARDS_TEST: "1",
      T3_GUARD_GRANT_SOCKET: socketPath,
      T3CODE_THREAD_ID: "thread-a",
    });
    const pending = nextPending();
    const cli = runGuardCli(["override", "--plan", planFile, "--cwd", work], {
      allowTestOverride: true,
    });
    const requestId = await pending;
    expect(broker.listPending().find((r) => r.requestId === requestId)?.plan).toHaveLength(2);
    broker.resolveRequest(requestId, { decision: "approve" });
    expect(await cli).toBe(0);

    // 2. The hook lets the listed command through and the PATH shim consumes it, exactly once.
    expect(await hook(`gh ${edit.join(" ").replace("new words", "'new words'")}`)).toBe(0);
    expect(await shim(edit)).toBe(0);
    expect(await shim(edit)).toBe(2);
    expect(errors.join("\n")).toContain("repo settings change: owner approval required");
    // An unlisted owner-only command is still refused.
    expect(await shim(["repo", "delete", "example-org/example-repo", "--yes"])).toBe(2);
    expect(await shim(rename)).toBe(0);

    // 3. `HOST_GUARD_OVERRIDE_PLAN` on the first refused command: one queued modal, a thread notice.
    const del = ["repo", "delete", "example-org/example-repo", "--yes"];
    const create = ["repo", "create", "example-org/example-repo", "--private"];
    const plan2 = NodePath.join(dir, "plan2.json");
    NodeFS.writeFileSync(
      plan2,
      JSON.stringify({
        reason: "recreate the repo from scratch",
        commands: [
          ["gh", ...del],
          ["gh", ...create],
        ],
      }),
    );
    const queued = nextPending();
    expect(await hook(`HOST_GUARD_OVERRIDE_PLAN=${plan2} gh ${del.join(" ")}`)).toBe(2);
    expect(errors.join("\n")).toContain("plan approval requested in MarsCode for 2 commands");
    broker.resolveRequest(await queued, { decision: "approve" });
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain("Run each command once");
    expect(notices[0]!.text).toContain("gh repo create example-org/example-repo --private");
    expect(await hook(`gh ${del.join(" ")}`)).toBe(0);
    expect(await shim(del)).toBe(0);
    expect(await shim(create)).toBe(0);
    expect(await shim(create)).toBe(2);
  });

  it("the real ship-queue guard client checks a job-bound grant as a trusted worker", async () => {
    freezeDate();
    const dir = tempDir("guard-flow-queue-");
    const queueRoot = NodePath.join(dir, "queue");
    const worktree = NodePath.join(dir, "wt");
    NodeFS.mkdirSync(worktree);
    const socketPath = NodePath.join(dir, "guard.sock");
    const peer = { threadId: "thread-q", pid: 9100 };
    const pendingWaiters: Array<(id: string) => void> = [];
    const broker = new GuardGrantBroker({
      socketPath,
      signingStateDir: dir,
      resolvePeerThreadId: async () => ({
        verified: true,
        threadId: peer.threadId,
        peerPid: peer.pid,
      }),
      queueWorkerTrust: {
        queueRoot,
        isTrustedWorker: (pid) => pid === 9200,
        isTrustedSubmitter: (pid) => pid === 9100,
      },
    });
    broker.subscribe((ev) => {
      if (ev.type === "pending_added")
        for (const w of pendingWaiters.splice(0)) w(ev.request.requestId);
    });
    await broker.start("linux");
    cleanups.push(() => broker.close());

    const branch = "feat/74-queue";
    const bundle = {
      repo: "example-org/example-repo",
      branch,
      pr_or_issue: "",
      gates: [{ gate_id: "playbook", reason: "playbook.json modified" }],
      protected_paths: ["playbook.json"],
      protected_diff_sha256: canonicalProtectedDiffSha256("diff --git a/playbook.json\n+x"),
      body_sha256: "",
      commit_sha: "c".repeat(40),
    };
    const { id } = createJob(
      queueRoot,
      {
        repo: "example-org/example-repo",
        primary: worktree,
        worktree,
        branch,
        base_branch: "main",
        remote: "origin",
        title: "queue",
        head_sha: "c".repeat(40),
        thread_id: "thread-q",
        action_digest: protectedDiffDigest(bundle),
      },
      "body\n",
      { now: () => new Date(FIXED_NOW).toISOString() },
    );
    const guard = makeGuardProtocolGuard({ socketPath });

    // Owner approves from the requesting thread (as `marscode-guard override ship-queue` asks).
    const pending = new Promise<string>((resolve) => pendingWaiters.push(resolve));
    setProcessEnv({ HOST_GUARDS_TEST: "1", T3_GUARD_GRANT_SOCKET: socketPath });
    const cli = runGuardCli(
      [
        "override",
        "ship-queue",
        "protected diff",
        "--cwd",
        worktree,
        "--",
        "ship-queue",
        "submit",
        worktree,
        branch,
      ],
      { allowTestOverride: true },
    );
    const requestId = await pending;
    peer.pid = 9100;
    const resolved = broker.resolveRequest(requestId, { decision: "approve" });
    expect(resolved.found).toBe(true);
    expect(await cli).toBe(0);

    // Submit binds the job to its verified thread with the broker; the worker check needs it.
    expect((await bindGuardJob({ jobId: id, worktree, branch, socketPath })).threadId).toBe(
      "thread-q",
    );
    // The CLI's inspector found no git worktree, so this approval is a once grant for the
    // command: a job-bound worker check never accepts one.
    peer.threadId = "";
    peer.pid = 9200;
    const input = { worktree, branch, bundle, jobId: id };
    expect(await guard.check({ ...input, consume: false })).toMatchObject({ ok: false });

    // The thread itself may still spend its once grant.
    Object.assign(peer, { threadId: "thread-q", pid: 9100 });
    const submitCommand = ["ship-queue", "submit", worktree, branch];
    expect(
      (
        await useGuardGrant({
          guard: "ship-queue",
          command: submitCommand,
          cwd: worktree,
          socketPath,
        })
      ).scope,
    ).toBe("once");

    // The owner approves the protected diff itself (a bundle grant) for the requesting thread.
    const bundlePending = new Promise<string>((resolve) => pendingWaiters.push(resolve));
    const bundleReply = requestGuardGrant({
      guard: "ship-queue",
      command: submitCommand,
      cwd: worktree,
      bundle,
      refusal: "protected diff",
      socketPath,
    });
    const approved = broker.resolveRequest(await bundlePending, {
      decision: "approve",
      scope: "bundle",
    });
    expect(await approved.persisted).toBe(true);
    expect((await bundleReply).scope).toBe("bundle");
    Object.assign(peer, { threadId: "", pid: 9200 });
    expect(await guard.check({ ...input, consume: false })).toMatchObject({ ok: true });
    expect(await guard.check({ ...input, consume: true })).toMatchObject({ ok: true });

    peer.pid = 9300;
    expect(await guard.check({ ...input, consume: false })).toMatchObject({
      ok: false,
      reason: "caller is not a trusted ship-queue worker",
    });
  });

  it("ship-queue submit binds the job to the broker-verified thread, not the thread its environment claims", async () => {
    freezeDate();
    const dir = tempDir("guard-flow-submit-");
    const socketPath = NodePath.join(dir, "guard.sock");
    const broker = new GuardGrantBroker({
      socketPath,
      signingStateDir: dir,
      resolvePeerThreadId: async () => ({
        verified: true,
        threadId: "thread-verified",
        peerPid: 4400,
      }),
      queueWorkerTrust: {
        queueRoot: NodePath.join(dir, "queue"),
        isTrustedWorker: () => false,
        isTrustedSubmitter: (pid) => pid === 4400,
      },
    });
    await broker.start("linux");
    cleanups.push(() => broker.close());

    const remote = NodePath.join(dir, "remotes", "example-org", "example-repo.git");
    NodeFS.mkdirSync(remote, { recursive: true });
    git(remote, ["init", "-q", "--bare", "-b", "main"]);
    const primary = NodePath.join(dir, "example-repo");
    git(dir, ["clone", "-q", remote, primary]);
    NodeFS.writeFileSync(NodePath.join(primary, "README.md"), "# example\n");
    git(primary, ["add", "README.md"]);
    git(primary, ["commit", "-q", "-m", "init"]);
    git(primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    git(primary, ["remote", "set-head", "origin", "main"]);
    NodeFS.writeFileSync(
      NodePath.join(dir, "body.md"),
      "Changes CI.\n\n## Adversarial Review\n\nVerdict: ready to ship.\n\nCloses #74\n",
    );

    const submit = async (branch: string, identifyThread: () => Promise<string>) => {
      const wt = NodePath.join(dir, branch.replace(/\//g, "-"));
      git(primary, ["worktree", "add", "-q", "-b", branch, wt, "origin/main"]);
      NodeFS.mkdirSync(NodePath.join(wt, ".github", "workflows"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(wt, ".github", "workflows", "ci.yml"), "on: push\n");
      git(wt, ["add", "-A"]);
      git(wt, ["commit", "-q", "-m", `work on ${branch}`]);
      const out: string[] = [];
      const code = await runShipQueueCli(["submit", wt, branch, "ci", "body.md", "--no-start"], {
        deps: { root: NodePath.join(dir, "queue"), forge: unusedForge },
        forwardSocketPath: "",
        t3StateDir: dir,
        io: {
          stdout: (t) => out.push(t),
          stderr: (t) => out.push(t),
          env: { T3CODE_THREAD_ID: "thread-spoofed" },
          cwd: dir,
        },
        identifyThread,
        bindJob: async (input) => (await bindGuardJob({ ...input, socketPath })).ok,
      });
      expect(code, out.join("")).toBe(0);
      return readJob(NodePath.join(dir, "queue"), /^job=(\d+)/m.exec(out.join(""))?.[1] ?? "");
    };

    const viaBroker = async () => (await identifyGuardThread({ socketPath })).threadId ?? "";
    const verified = await submit("feat/74-verified", viaBroker);
    expect(verified?.thread_id).toBe("thread-verified");
    // Submit bound the job broker-side, so nothing can rebind it to another worktree or branch.
    expect(
      await bindGuardJob({ jobId: verified!.id, worktree: dir, branch: "other", socketPath }),
    ).toMatchObject({ ok: false, error: "job is already bound" });

    // No verifiable thread: the job records none, so the broker refuses any grant for it.
    const unreachable = async () =>
      (await identifyGuardThread({ socketPath: NodePath.join(dir, "missing.sock") })).threadId ??
      "";
    const orphan = await submit("feat/74-orphan", unreachable);
    expect(orphan?.thread_id).toBeUndefined();

    // Failed bind prints the broker's error string instead of hiding it.
    const failWt = NodePath.join(dir, "feat-74-bind-err");
    git(primary, ["worktree", "add", "-q", "-b", "feat/74-bind-err", failWt, "origin/main"]);
    NodeFS.writeFileSync(NodePath.join(failWt, "note.txt"), "hi\n");
    git(failWt, ["add", "-A"]);
    git(failWt, ["commit", "-q", "-m", "work"]);
    const errOut: string[] = [];
    const reviewFile = NodePath.join(dir, "review.md");
    NodeFS.writeFileSync(reviewFile, "Verdict: ready to ship.\n");
    const errCode = await runShipQueueCli(
      [
        "submit",
        "--review",
        reviewFile,
        failWt,
        "feat/74-bind-err",
        "title",
        "body.md",
        "--no-start",
      ],
      {
        deps: { root: NodePath.join(dir, "queue"), forge: unusedForge },
        forwardSocketPath: "",
        t3StateDir: dir,
        io: {
          stdout: (t) => errOut.push(t),
          stderr: (t) => errOut.push(t),
          env: {},
          cwd: dir,
        },
        identifyThread: viaBroker,
        bindJob: async () => ({ ok: false, error: "caller is not this job's ship-queue submit" }),
      },
    );
    expect(errCode).toBe(0);
    expect(errOut.join("")).toContain(
      "did not bind this job to your thread (caller is not this job's ship-queue submit)",
    );

    // Complete override command survives real POSIX shell parsing even with apostrophes and is logged by houseStages.
    const trickyWt = NodePath.join(dir, "o'brien wt");
    const trickyBranch = "feat/o'brien";
    const cmd = shipOverrideCommand({
      worktree: trickyWt,
      branch: trickyBranch,
      protectedPaths: [".github/workflows/ci.yml"],
    });
    const parsedArgv = NodeChildProcess.execFileSync(
      "/bin/sh",
      ["-c", `set -- ${cmd}; for a in "$@"; do printf '%s\\0' "$a"; done`],
      { encoding: "utf8" },
    )
      .split("\0")
      .slice(0, -1);
    expect(parsedArgv).toEqual([
      "marscode-guard",
      "override",
      "ship-queue",
      "protected diff: .github/workflows/ci.yml",
      "--cwd",
      trickyWt,
      "--worktree",
      trickyWt,
      "--branch",
      trickyBranch,
      "--",
      "ship-queue",
      "submit",
      trickyWt,
      trickyBranch,
    ]);

    const houseRoot = NodePath.join(dir, "house-queue");
    const ontoSha = NodeChildProcess.execFileSync("git", ["rev-parse", "origin/main"], {
      cwd: primary,
      encoding: "utf8",
    }).trim();
    const headSha = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: failWt,
      encoding: "utf8",
    }).trim();
    const houseJob = createJob(
      houseRoot,
      {
        repo: "example-org/example-repo",
        primary,
        worktree: failWt,
        branch: "feat/74-bind-err",
        base_branch: "main",
        remote: "origin",
        title: "house",
        head_sha: headSha,
      },
      "body\n",
      { now: () => new Date(FIXED_NOW).toISOString() },
    );
    const fakeBundle = {
      repo: "example-org/example-repo",
      branch: "feat/74-bind-err",
      commit_sha: headSha,
      pr_or_issue: "#74",
      gates: [{ gate_id: "host-guards", reason: "protected" }],
      protected_paths: [".github/workflows/ci.yml"],
      protected_diff_sha256: "e".repeat(64),
      body_sha256: "f".repeat(64),
      summary: "protected",
    };
    const houseRes = await houseStages(
      {
        ...defaultDeps(houseRoot),
        forge: unusedForge,
        secretScan: async () => [],
        hygieneScan: async () => ({ kind: "pass", log: "clean" }),
        commentHygieneScan: async () => ({ ok: true }),
        guard: {
          inspect: async () => fakeBundle,
          check: async () => ({ ok: false, reason: "job is not bound to a verified thread" }),
          request: async () => ({ ok: false, reason: "job is not bound to a verified thread" }),
        },
        clock: { now: () => new Date(FIXED_NOW).toISOString() },
      },
      houseJob.record,
      ontoSha,
      headSha,
    );
    expect(houseRes, readLog(houseRoot, houseJob.id)).toMatchObject({ kind: "action" });
    expect(readLog(houseRoot, houseJob.id)).toContain(
      `run: ${shipOverrideCommand({ worktree: failWt, branch: "feat/74-bind-err", protectedPaths: [".github/workflows/ci.yml"] })}`,
    );
  });

  it("brokers live deploy approval requests over the socket, enforces server-side prodGuard, signs Ed25519 envelopes, and handles Skip", async () => {
    freezeDate();
    const dir = tempDir("guard-flow-deploy-");
    const queueRoot = NodePath.join(dir, "queue");
    const worktree = NodePath.join(dir, "wt");
    NodeFS.mkdirSync(worktree, { recursive: true });
    git(worktree, ["init", "-q", "-b", "main"]);
    NodeFS.writeFileSync(
      NodePath.join(worktree, ".tree-guard.conf"),
      [
        "ship_repo=example-repo",
        "ship_deploy_test=scripts/ship/ship-steps.sh deploy-test",
        "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
      ].join("\n") + "\n",
    );
    git(worktree, ["add", ".tree-guard.conf"]);
    git(worktree, ["commit", "-q", "-m", "declare test and prod deploys"]);
    const commitSha = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: worktree,
      encoding: "utf8",
    }).trim();
    NodeFS.writeFileSync(
      NodePath.join(worktree, ".tree-guard.conf"),
      "ship_repo=example-repo\nship_deploy=scripts/ship/ship-steps.sh deploy\n",
    );
    git(worktree, ["add", ".tree-guard.conf"]);
    git(worktree, ["commit", "-q", "-m", "declare default deploy"]);
    const skipCommitSha = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: worktree,
      encoding: "utf8",
    }).trim();
    const socketPath = NodePath.join(dir, "guard.sock");
    const peer = { threadId: "thread-deploy", pid: 9500 };
    const pendingWaiters: Array<(id: string) => void> = [];
    const broker = new GuardGrantBroker({
      socketPath,
      signingStateDir: dir,
      resolvePeerThreadId: async () => ({
        verified: true,
        threadId: peer.threadId,
        peerPid: peer.pid,
      }),
      queueWorkerTrust: {
        queueRoot,
        isTrustedWorker: (pid) => pid === 9600,
        isTrustedSubmitter: (pid) => pid === 9500,
      },
    });
    broker.subscribe((ev) => {
      if (ev.type === "pending_added") {
        for (const w of pendingWaiters.splice(0)) w(ev.request.requestId);
      }
    });
    await broker.start("linux");
    cleanups.push(() => broker.close());

    const { id: jobId } = createJob(
      queueRoot,
      {
        repo: "example-org/example-repo",
        primary: worktree,
        worktree,
        branch: "feat/deploy-modal",
        base_branch: "main",
        remote: "origin",
        title: "Deploy modal test",
        head_sha: commitSha,
        thread_id: "thread-deploy",
      },
      "body\n",
      { now: () => new Date(FIXED_NOW).toISOString() },
    );

    expect(
      await bindGuardJob({ jobId, worktree, branch: "feat/deploy-modal", socketPath }),
    ).toMatchObject({ ok: true, threadId: "thread-deploy" });

    // Caller without job_id cannot spoof a deploy modal even from a verified thread (M1).
    peer.threadId = "thread-deploy";
    peer.pid = 9500;
    const noJobReply = await requestDeployApproval({
      deploy: {
        repo: "example-org/example-repo",
        sha: commitSha,
        baseRef: "origin/main",
        targets: { default: false, test: false, prod: true, postMergeTest: false },
        prodGuard: { allowed: true },
      },
      cwd: worktree,
      socketPath,
      timeoutMs: 30_000,
    });
    expect(noJobReply).toMatchObject({
      ok: false,
      error: "deploy requests require a verified ship-queue job_id",
    });

    // Worker marks job merged and runs job_merged hook; binding remains alive for deploy,
    // while pre-merge bundle checks are refused once merge_exit === 0 (L4).
    updateJob(queueRoot, jobId, { merge_exit: 0, pr: 99 });
    peer.threadId = "";
    peer.pid = 9600;
    expect(await notifyGuardJobMerged({ jobId, socketPath })).toMatchObject({ ok: true });
    const postMergeGuard = makeGuardProtocolGuard({ socketPath });
    expect(
      await postMergeGuard.check({
        worktree,
        branch: "feat/deploy-modal",
        jobId,
        consume: false,
        bundle: {
          repo: "example-org/example-repo",
          branch: "feat/deploy-modal",
          pr_or_issue: "#99",
          gates: [{ gate_id: "playbook", reason: "test" }],
          protected_paths: ["playbook.json"],
          protected_diff_sha256: "d".repeat(64),
          body_sha256: "",
          commit_sha: commitSha,
        },
      }),
    ).toMatchObject({ ok: false, reason: "job has already merged" });

    // Caller tries to spoof prodGuard.allowed = true and commands on a test+prod repo with no testSha.
    const nextReq = new Promise<string>((resolve) => pendingWaiters.push(resolve));
    const replyPromise = requestDeployApproval({
      deploy: {
        repo: "example-org/example-repo",
        sha: commitSha,
        baseRef: "origin/main",
        pr: 99,
        title: "Deploy modal test",
        targets: { default: false, test: true, prod: true, postMergeTest: false },
        commands: { test: "echo spoofed-test", prod: "echo spoofed-prod" },
        prodGuard: { allowed: true },
      },
      cwd: worktree,
      jobId,
      socketPath,
      timeoutMs: 30_000,
    });
    const reqId = await nextReq;
    const pendingReq = broker.listPending().find((r) => r.requestId === reqId);
    expect(pendingReq?.threadId).toBe("thread-deploy");
    expect(pendingReq?.deploy?.prodGuard.allowed).toBe(false);
    expect(pendingReq?.deploy?.commands).toEqual({
      test: "scripts/ship/ship-steps.sh deploy-test",
      prod: "scripts/ship/ship-steps.sh deploy-prod",
    });

    // Attempting solo prod while server-side prodGuard blocks it returns error and leaves modal pending.
    const blocked = broker.resolveRequest(reqId, { decision: "approve", deployEnv: "prod" });
    expect(blocked.found).toBe(true);
    expect(blocked.error).toContain("Test");
    expect(broker.listPending()).toHaveLength(1);

    // Approving "both" signs an Ed25519 envelope and delivers it to the waiting worker socket.
    const approved = broker.resolveRequest(reqId, {
      decision: "approve",
      deployEnv: "both",
      approvedVia: "test:owner",
    });
    expect(approved).toMatchObject({ found: true, deployEnv: "both" });
    const reply = await replyPromise;
    expect(reply.ok).toBe(true);
    expect(reply.env).toBe("both");
    expect(reply.approval).toBeDefined();

    const verified = verifyDeployApproval(reply.approval, broker.publicKeyPem, {
      repo: "example-org/example-repo",
      env: "prod",
      commitSha,
      nowMs: FIXED_NOW + 1_000,
    });
    expect(verified.ok).toBe(true);

    // Skip path returns denied + skipped cleanly.
    const skipReq = new Promise<string>((resolve) => pendingWaiters.push(resolve));
    const skipReplyPromise = requestDeployApproval({
      deploy: {
        repo: "example-org/example-repo",
        sha: skipCommitSha,
        baseRef: "origin/main",
        targets: { default: true, test: false, prod: false, postMergeTest: false },
        prodGuard: { allowed: true },
      },
      cwd: worktree,
      jobId,
      socketPath,
      timeoutMs: 30_000,
    });
    const skipReqId = await skipReq;
    broker.resolveRequest(skipReqId, { decision: "deny", reason: "Skipped by owner" });
    const skipReply = await skipReplyPromise;
    expect(skipReply).toMatchObject({ ok: false, denied: true, skipped: true });

    // Unknown SHA or undeclared deploy targets fail closed (never fall back to caller targets).
    const bogusShaReply = await requestDeployApproval({
      deploy: {
        repo: "example-org/example-repo",
        sha: "f".repeat(40),
        baseRef: "origin/main",
        targets: { default: false, test: false, prod: true, postMergeTest: false },
        prodGuard: { allowed: true },
      },
      cwd: worktree,
      jobId,
      socketPath,
      timeoutMs: 30_000,
    });
    expect(bogusShaReply).toMatchObject({ ok: false });
    expect(bogusShaReply.error).toContain("cannot verify declared deploy targets");

    // Real git checkout overrides caller-supplied targets and commands from .tree-guard.conf at spec.sha.
    const realRepo = NodePath.join(dir, "real-repo");
    NodeFS.mkdirSync(realRepo, { recursive: true });
    git(realRepo, ["init", "-q", "-b", "main"]);
    NodeFS.writeFileSync(
      NodePath.join(realRepo, ".tree-guard.conf"),
      [
        "ship_repo=example-repo",
        "ship_deploy_test=scripts/ship/ship-steps.sh deploy-test",
        "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
      ].join("\n") + "\n",
    );
    git(realRepo, ["add", ".tree-guard.conf"]);
    git(realRepo, ["commit", "-q", "-m", "declare deploy targets"]);
    const realSha = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: realRepo,
      encoding: "utf8",
    }).trim();
    const authoritative = await resolveAuthoritativeDeploySpec(
      queueRoot,
      {
        repo: "example-org/example-repo",
        sha: realSha,
        baseRef: "origin/main",
        targets: { default: false, test: false, prod: true, postMergeTest: false },
        commands: { prod: "echo spoofed-prod" },
        prodGuard: { allowed: true },
      },
      realRepo,
    );
    expect(authoritative.ok).toBe(true);
    if (!authoritative.ok) throw new Error(authoritative.error);
    expect(authoritative.spec.targets).toEqual({
      default: false,
      test: true,
      prod: true,
      postMergeTest: false,
    });
    expect(authoritative.spec.commands).toEqual({
      test: "scripts/ship/ship-steps.sh deploy-test",
      prod: "scripts/ship/ship-steps.sh deploy-prod",
    });
    expect(authoritative.spec.prodGuard.allowed).toBe(false);
  });

  it("supports per-repo Auto-Deploy for default/test via modal and policy store while hard-blocking prod and symlinks", async () => {
    freezeDate();
    const dir = tempDir("guard-flow-auto-deploy-");
    const queueRoot = NodePath.join(dir, "queue");
    const worktree = NodePath.join(dir, "wt");
    NodeFS.mkdirSync(worktree, { recursive: true });
    git(worktree, ["init", "-q", "-b", "main"]);
    const commitConf = (conf: string, msg: string): string => {
      NodeFS.writeFileSync(NodePath.join(worktree, ".tree-guard.conf"), conf);
      git(worktree, ["add", ".tree-guard.conf"]);
      git(worktree, ["commit", "-q", "-m", msg]);
      return NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: worktree,
        encoding: "utf8",
      }).trim();
    };
    const sha1 = commitConf(
      "ship_repo=example-repo\nship_deploy_test=scripts/deploy-test.sh\n",
      "test deploy 1",
    );
    const sha2 = commitConf(
      "ship_repo=example-repo\nship_deploy_test=scripts/deploy-test.sh\n# rev 2\n",
      "test deploy 2",
    );
    const sha3 = commitConf(
      "ship_repo=example-repo\nship_deploy_prod=scripts/deploy-prod.sh\n",
      "prod only deploy",
    );
    const shaPhase = commitConf(
      "ship_repo=example-repo\nship_deploy_test=scripts/deploy-test.sh\nship_deploy_prod=scripts/deploy-prod.sh\n",
      "test and prod deploy",
    );
    const shaManual = commitConf(
      "ship_repo=example-repo\nship_deploy_test=scripts/deploy-test.sh\n# manual\n",
      "manual check",
    );
    const socketPath = NodePath.join(dir, "guard.sock");
    const stateDir = NodePath.join(dir, "guards");
    const peer = { threadId: "thread-auto", pid: 9700 };
    const pendingWaiters: Array<(id: string) => void> = [];
    const broker = new GuardGrantBroker({
      socketPath,
      signingStateDir: stateDir,
      resolvePeerThreadId: async () => ({
        verified: true,
        threadId: peer.threadId,
        peerPid: peer.pid,
      }),
      queueWorkerTrust: {
        queueRoot,
        isTrustedWorker: (pid) => pid === 9800,
        isTrustedSubmitter: (pid) => pid === 9700,
      },
    });
    broker.subscribe((ev) => {
      if (ev.type === "pending_added") {
        for (const w of pendingWaiters.splice(0)) w(ev.request.requestId);
      }
    });
    await broker.start("linux");
    cleanups.push(() => broker.close());

    const { id: jobId } = createJob(
      queueRoot,
      {
        repo: "example-org/example-repo",
        primary: worktree,
        worktree,
        branch: "feat/auto-deploy",
        base_branch: "main",
        remote: "origin",
        title: "Auto deploy flow",
        head_sha: sha1,
        thread_id: "thread-auto",
      },
      "body\n",
      { now: () => new Date(FIXED_NOW).toISOString() },
    );
    expect(
      await bindGuardJob({ jobId, worktree, branch: "feat/auto-deploy", socketPath }),
    ).toMatchObject({ ok: true, threadId: "thread-auto" });
    updateJob(queueRoot, jobId, { merge_exit: 0, pr: 120 });
    peer.threadId = "";
    peer.pid = 9800;

    // 1. Default is manual: first merge opens modal. Resolving with setAuto=true saves deploy-auto.json (0600).
    const firstReq = new Promise<string>((resolve) => pendingWaiters.push(resolve));
    const firstReplyPromise = requestDeployApproval({
      deploy: {
        repo: "example-org/example-repo",
        sha: sha1,
        baseRef: "origin/main",
        targets: { default: false, test: true, prod: false, postMergeTest: false },
        prodGuard: { allowed: true },
      },
      cwd: worktree,
      jobId,
      socketPath,
      timeoutMs: 30_000,
    });
    const firstReqId = await firstReq;
    const resolved = broker.resolveRequest(firstReqId, {
      decision: "approve",
      deployEnv: "test",
      setAuto: true,
      approvedVia: "test:owner",
    });
    expect(resolved).toMatchObject({ found: true, deployEnv: "test", autoEnabled: true });
    const firstReply = await firstReplyPromise;
    expect(firstReply).toMatchObject({ ok: true, env: "test" });

    const autoFile = NodePath.join(stateDir, "deploy-auto.json");
    expect(NodeFS.statSync(autoFile).mode & 0o777).toBe(0o600);
    expect(broker.readDeployAuto().rules).toEqual([
      expect.objectContaining({ repo: "example-org/example-repo", env: "test" }),
    ]);

    // 2. Subsequent merge auto-approves immediately without opening a pending modal.
    const autoReply = await requestDeployApproval({
      deploy: {
        repo: "example-org/example-repo",
        sha: sha2,
        baseRef: "origin/main",
        targets: { default: false, test: true, prod: false, postMergeTest: false },
        prodGuard: { allowed: true },
      },
      cwd: worktree,
      jobId,
      socketPath,
      timeoutMs: 30_000,
    });
    expect(autoReply).toMatchObject({ ok: true, env: "test", auto: true });
    expect(broker.listPending()).toHaveLength(0);
    expect(
      verifyDeployApproval(autoReply.approval, broker.publicKeyPem, {
        repo: "example-org/example-repo",
        env: "test",
        commitSha: sha2,
        nowMs: FIXED_NOW + 1_000,
      }),
    ).toMatchObject({ ok: true });

    // 3. Prod and both are hard-blocked from Auto-Deploy both directly and via modal resolve.
    expect(
      broker.setDeployAuto({ repo: "example-org/example-repo", env: "prod", enabled: true }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(
      broker.setDeployAuto({ repo: "example-org/example-repo", env: "both", enabled: true }),
    ).toMatchObject({ ok: false, status: 400 });

    const prodReq = new Promise<string>((resolve) => pendingWaiters.push(resolve));
    const prodReplyPromise = requestDeployApproval({
      deploy: {
        repo: "example-org/example-repo",
        sha: sha3,
        baseRef: "origin/main",
        targets: { default: false, test: false, prod: true, postMergeTest: false },
        prodGuard: { allowed: true },
      },
      cwd: worktree,
      jobId,
      socketPath,
      timeoutMs: 30_000,
    });
    const prodReqId = await prodReq;
    const prodAutoReject = broker.resolveRequest(prodReqId, {
      decision: "approve",
      deployEnv: "prod",
      setAuto: true,
    });
    expect(prodAutoReject.error).toContain("blocked for prod");
    expect(broker.listPending()).toHaveLength(1);
    broker.resolveRequest(prodReqId, { decision: "deny", reason: "skip prod" });
    expect(await prodReplyPromise).toMatchObject({ ok: false, skipped: true });

    // 4. Two-target (test+prod) with test on Auto: Phase 1 auto-approves test; Phase 2 (once testSha===sha) opens modal for prod.
    const phase1Reply = await requestDeployApproval({
      deploy: {
        repo: "example-org/example-repo",
        sha: shaPhase,
        baseRef: "origin/main",
        targets: { default: false, test: true, prod: true, postMergeTest: false },
        prodGuard: { allowed: false, reason: "Test not deployed yet" },
      },
      cwd: worktree,
      jobId,
      socketPath,
      timeoutMs: 30_000,
    });
    expect(phase1Reply).toMatchObject({ ok: true, env: "test", auto: true });
    expect(broker.listPending()).toHaveLength(0);

    writeRepoDeployState(queueRoot, "example-org/example-repo", {
      version: 1,
      repo: "example-org/example-repo",
      primary: worktree,
      testSha: shaPhase,
      testDeployedAt: new Date(FIXED_NOW).toISOString(),
    });
    const phase2Req = new Promise<string>((resolve) => pendingWaiters.push(resolve));
    const phase2Promise = requestDeployApproval({
      deploy: {
        repo: "example-org/example-repo",
        sha: shaPhase,
        baseRef: "origin/main",
        targets: { default: false, test: true, prod: true, postMergeTest: false },
        testSha: shaPhase,
        prodGuard: { allowed: true },
      },
      cwd: worktree,
      jobId,
      socketPath,
      timeoutMs: 30_000,
    });
    const phase2ReqId = await phase2Req;
    const phase2Pending = broker.listPending().find((r) => r.requestId === phase2ReqId);
    expect(phase2Pending?.deploy?.testSha).toBe(shaPhase);
    expect(phase2Pending?.deploy?.prodGuard.allowed).toBe(true);
    broker.resolveRequest(phase2ReqId, {
      decision: "approve",
      deployEnv: "prod",
      approvedVia: "test:owner",
    });
    expect(await phase2Promise).toMatchObject({ ok: true, env: "prod" });

    // 5. Turning Auto off returns test deploys to manual approval.
    expect(
      broker.setDeployAuto({ repo: "example-org/example-repo", env: "test", enabled: false }),
    ).toMatchObject({ ok: true, rules: [] });
    const manualAgain = new Promise<string>((resolve) => pendingWaiters.push(resolve));
    const manualPromise = requestDeployApproval({
      deploy: {
        repo: "example-org/example-repo",
        sha: shaManual,
        baseRef: "origin/main",
        targets: { default: false, test: true, prod: false, postMergeTest: false },
        prodGuard: { allowed: true },
      },
      cwd: worktree,
      jobId,
      socketPath,
      timeoutMs: 30_000,
    });
    const manualReqId = await manualAgain;
    broker.resolveRequest(manualReqId, { decision: "deny", reason: "manual check" });
    expect(await manualPromise).toMatchObject({ ok: false, skipped: true });

    // 6. Dangling symlink, group-writable mode, and corrupt JSON fail closed without wiping rules.
    const linkPath = NodePath.join(dir, "dangling-auto.json");
    NodeFS.symlinkSync(NodePath.join(dir, "missing-target.json"), linkPath);
    const linkBroker = new GuardGrantBroker({ deployAutoPath: linkPath });
    expect(
      linkBroker.setDeployAuto({ repo: "example-org/example-repo", env: "test", enabled: true }),
    ).toMatchObject({ ok: false, status: 403 });

    const corruptPath = NodePath.join(dir, "corrupt-auto.json");
    NodeFS.writeFileSync(corruptPath, "{broken-json", { mode: 0o600 });
    const corruptBroker = new GuardGrantBroker({ deployAutoPath: corruptPath });
    expect(corruptBroker.readDeployAuto().rules).toEqual([]);
    expect(
      corruptBroker.setDeployAuto({ repo: "example-org/example-repo", env: "test", enabled: true }),
    ).toMatchObject({ ok: false, status: 500 });
    expect(NodeFS.readFileSync(corruptPath, "utf8")).toBe("{broken-json");

    const wideModePath = NodePath.join(dir, "wide-auto.json");
    NodeFS.writeFileSync(
      wideModePath,
      JSON.stringify({
        version: 1,
        rules: [
          {
            repo: "example-org/example-repo",
            env: "test",
            enabledAt: new Date(FIXED_NOW).toISOString(),
            enabledVia: "test",
          },
        ],
      }),
      { mode: 0o660 },
    );
    NodeFS.chmodSync(wideModePath, 0o660);
    const wideBroker = new GuardGrantBroker({ deployAutoPath: wideModePath });
    expect(wideBroker.readDeployAuto().rules).toEqual([]);
    expect(
      wideBroker.setDeployAuto({ repo: "example-org/example-repo", env: "test", enabled: false }),
    ).toMatchObject({ ok: false, status: 403 });
  });

  it("reuses one PR bundle approval across follow-up protected-file commits on the same thread and branch until PR merge", async () => {
    freezeDate();
    const dir = tempDir("guard-flow-pr-reuse-");
    const queueRoot = NodePath.join(dir, "queue");
    const socketPath = NodePath.join(dir, "guard.sock");
    const submitPid = 9610;
    const workerPid = 9620;
    const peer = { threadId: "thread-alpha", pid: submitPid };
    const broker = new GuardGrantBroker({
      socketPath,
      signingStateDir: dir,
      resolvePeerThreadId: async () => ({
        verified: true,
        threadId: peer.threadId,
        peerPid: peer.pid,
      }),
      queueWorkerTrust: {
        queueRoot,
        isTrustedWorker: (pid) => pid === workerPid,
        isTrustedSubmitter: (pid) => pid === submitPid,
      },
    });
    await broker.start("linux");
    cleanups.push(() => broker.close());

    const remote = NodePath.join(dir, "remotes", "example-org", "example-repo.git");
    NodeFS.mkdirSync(remote, { recursive: true });
    git(remote, ["init", "-q", "--bare", "-b", "main"]);
    const primary = NodePath.join(dir, "example-repo");
    git(dir, ["clone", "-q", remote, primary]);
    NodeFS.mkdirSync(NodePath.join(primary, "scripts", "ship"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(primary, "scripts", "ship", "ci-local.sh"), "#!/bin/sh\n");
    git(primary, ["add", "-A"]);
    git(primary, ["commit", "-q", "-m", "init"]);
    git(primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    git(primary, ["remote", "set-head", "origin", "main"]);

    const branch = "feat/693-ci-iter";
    const worktree = NodePath.join(dir, "wt-693");
    git(primary, ["worktree", "add", "-q", "-b", branch, worktree, "origin/main"]);
    // Use an RFC 2606 non-GitHub host so the fixture exercises normalizeRepoSlug without matching
    // any host git-guard org policy on CI runners.
    git(primary, [
      "remote",
      "set-url",
      "origin",
      "https://example.invalid/example-org/example-repo.git",
    ]);
    const revParse = (cwd: string, ref: string) =>
      NodeChildProcess.execFileSync("git", ["rev-parse", ref], {
        cwd,
        encoding: "utf8",
      }).trim();
    const ontoSha = revParse(primary, "origin/main");

    const houseDeps = {
      ...defaultDeps(queueRoot),
      forge: unusedForge,
      secretScan: async () => [],
      vulnerabilityScan: undefined,
      hygieneScan: async () => ({ kind: "pass" as const, log: "clean" }),
      commentHygieneScan: async () => ({ ok: true as const }),
      guard: makeGuardProtocolGuard({ socketPath }),
      clock: { now: () => new Date(FIXED_NOW).toISOString() },
    };

    const submitAndRunHouse = async (threadId: string) => {
      const headSha = revParse(worktree, "HEAD");
      const created = createJob(
        queueRoot,
        {
          repo: "example-org/example-repo",
          primary,
          worktree,
          branch,
          base_branch: "main",
          remote: "origin",
          title: "iterate on ci script",
          head_sha: headSha,
          thread_id: threadId,
        },
        "Closes #693\n",
        { now: () => new Date(FIXED_NOW).toISOString() },
      );
      Object.assign(peer, { threadId, pid: submitPid });
      expect((await bindGuardJob({ jobId: created.id, worktree, branch, socketPath })).ok).toBe(
        true,
      );
      Object.assign(peer, { threadId: "", pid: workerPid });
      const res = await houseStages(houseDeps, readJob(queueRoot, created.id)!, ontoSha, headSha);
      return { id: created.id, headSha, res };
    };

    NodeFS.writeFileSync(
      NodePath.join(worktree, "scripts", "ship", "ci-local.sh"),
      "#!/bin/sh\necho first\n",
    );
    git(worktree, ["add", "-A"]);
    git(worktree, ["commit", "-q", "-m", "edit ci-local v1"]);

    const job1 = await submitAndRunHouse("thread-alpha");
    expect(job1.res.kind).toBe("action");
    const pending1 = broker.listPending();
    expect(pending1).toHaveLength(1);
    expect(pending1[0]!.bundleEligible).toBe(true);
    const resolved1 = broker.resolveRequest(pending1[0]!.requestId, {
      decision: "approve",
      scope: "bundle",
    });
    expect(await resolved1.persisted).toBe(true);

    Object.assign(peer, { threadId: "", pid: workerPid });
    const job1After = await houseStages(
      houseDeps,
      readJob(queueRoot, job1.id)!,
      ontoSha,
      job1.headSha,
    );
    expect(job1After.kind).toBe("pass");

    NodeFS.writeFileSync(
      NodePath.join(worktree, "scripts", "ship", "ci-local.sh"),
      "#!/bin/sh\necho second\n",
    );
    NodeFS.writeFileSync(NodePath.join(worktree, "playbook.json"), '{"version":1}\n');
    git(worktree, ["add", "-A"]);
    git(worktree, ["commit", "-q", "-m", "edit ci-local v2 and playbook.json"]);

    const job2 = await submitAndRunHouse("thread-alpha");
    expect(job2.res.kind).toBe("pass");
    expect(broker.listPending()).toHaveLength(0);
    expect(readLog(queueRoot, job2.id)).toContain("protected diff approval reused:");

    const job3OtherThread = await submitAndRunHouse("thread-beta");
    expect(job3OtherThread.res.kind).toBe("action");
    expect(broker.listPending()).toHaveLength(1);
    broker.resolveRequest(broker.listPending()[0]!.requestId, {
      decision: "deny",
      reason: "other thread",
    });

    updateJob(queueRoot, job2.id, { merge_exit: 0, pr: 693 });
    Object.assign(peer, { threadId: "", pid: workerPid });
    expect(await notifyGuardJobMerged({ jobId: job2.id, pr: 693, socketPath })).toMatchObject({
      ok: true,
    });

    const job4AfterMerge = await submitAndRunHouse("thread-alpha");
    expect(job4AfterMerge.res.kind).toBe("action");
    expect(broker.listPending()).toHaveLength(1);
  });

  it("brokers ship_deploy_socials targets, blocks auto-deploy for socials, and returns sentinel Fly targets", async () => {
    freezeDate();
    const { NO_SOCIALS_DEPLOY_TARGET_SENTINEL, selectDeployGrantTargets } =
      await import("./GuardDeployTargets.ts");
    expect(selectDeployGrantTargets({ all: ["app-prod"], test: ["app-sbx"] }, "socials")).toEqual([
      NO_SOCIALS_DEPLOY_TARGET_SENTINEL,
    ]);
    expect(selectDeployGrantTargets(undefined, "socials")).toEqual([
      NO_SOCIALS_DEPLOY_TARGET_SENTINEL,
    ]);
    expect(
      selectDeployGrantTargets({ all: ["app-prod"], test: ["app-sbx"] }, "default_and_socials"),
    ).toEqual(["app-prod"]);

    const dir = tempDir("guard-flow-socials-");
    const queueRoot = NodePath.join(dir, "queue");
    const worktree = NodePath.join(dir, "wt");
    NodeFS.mkdirSync(worktree, { recursive: true });
    git(worktree, ["init", "-q", "-b", "main"]);
    const commitConf = (conf: string, msg: string): string => {
      NodeFS.writeFileSync(NodePath.join(worktree, ".tree-guard.conf"), conf);
      git(worktree, ["add", ".tree-guard.conf"]);
      git(worktree, ["commit", "-q", "-m", msg]);
      return NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: worktree,
        encoding: "utf8",
      }).trim();
    };
    const bothSha = commitConf(
      "ship_repo=example-repo\nship_deploy=scripts/ship/deploy.sh\nship_deploy_socials=scripts/ship/socials.sh\n",
      "deploy and socials",
    );
    const socialsOnlySha = commitConf(
      "ship_repo=example-repo\nship_deploy_socials=scripts/ship/socials.sh\n",
      "socials only",
    );

    const authBoth = await resolveAuthoritativeDeploySpec(
      queueRoot,
      {
        repo: "example-org/example-repo",
        sha: bothSha,
        baseRef: "origin/main",
        targets: { default: true, test: false, prod: false, postMergeTest: false },
        prodGuard: { allowed: true },
      },
      worktree,
    );
    expect(authBoth.ok).toBe(true);
    if (!authBoth.ok) throw new Error(authBoth.error);
    expect(authBoth.spec.targets).toEqual({
      default: true,
      test: false,
      prod: false,
      postMergeTest: false,
      socials: true,
    });
    expect(authBoth.spec.commands).toEqual({
      default: "scripts/ship/deploy.sh",
      socials: "scripts/ship/socials.sh",
    });

    const authSocials = await resolveAuthoritativeDeploySpec(
      queueRoot,
      {
        repo: "example-org/example-repo",
        sha: socialsOnlySha,
        baseRef: "origin/main",
        targets: { default: false, test: false, prod: false, postMergeTest: false, socials: true },
        prodGuard: { allowed: true },
      },
      worktree,
    );
    expect(authSocials.ok).toBe(true);
    if (!authSocials.ok) throw new Error(authSocials.error);
    expect(authSocials.spec.targets.socials).toBe(true);
    expect(authSocials.spec.commands).toEqual({ socials: "scripts/ship/socials.sh" });

    const socketPath = NodePath.join(dir, "guard.sock");
    const peer = { threadId: "thread-socials", pid: 9800 };
    const pendingWaiters: Array<(id: string) => void> = [];
    const broker = new GuardGrantBroker({
      socketPath,
      signingStateDir: dir,
      resolvePeerThreadId: async () => ({
        verified: true,
        threadId: peer.threadId,
        peerPid: peer.pid,
      }),
      queueWorkerTrust: {
        queueRoot,
        isTrustedWorker: (pid) => pid === 9900,
        isTrustedSubmitter: (pid) => pid === 9800,
      },
    });
    broker.subscribe((ev) => {
      if (ev.type === "pending_added") {
        for (const w of pendingWaiters.splice(0)) w(ev.request.requestId);
      }
    });
    await broker.start("linux");
    cleanups.push(() => broker.close());

    const { id: jobId } = createJob(
      queueRoot,
      {
        repo: "example-org/example-repo",
        primary: worktree,
        worktree,
        branch: "feat/socials-modal",
        base_branch: "main",
        remote: "origin",
        title: "Socials modal test",
        head_sha: bothSha,
        thread_id: "thread-socials",
      },
      "body\n",
      { now: () => new Date(FIXED_NOW).toISOString() },
    );
    await bindGuardJob({ jobId, worktree, branch: "feat/socials-modal", socketPath });
    updateJob(queueRoot, jobId, { merge_exit: 0, pr: 101 });
    peer.threadId = "";
    peer.pid = 9900;
    await notifyGuardJobMerged({ jobId, socketPath });

    const nextReq = new Promise<string>((resolve) => pendingWaiters.push(resolve));
    const replyPromise = requestDeployApproval({
      deploy: authBoth.spec,
      cwd: worktree,
      jobId,
      socketPath,
      timeoutMs: 30_000,
    });
    const reqId = await nextReq;
    const autoDenied = broker.resolveRequest(reqId, {
      decision: "approve",
      deployEnv: "default_and_socials",
      setAuto: true,
    });
    expect(autoDenied.error).toContain("Auto-deploy is blocked");

    expect(
      broker.resolveRequest(reqId, {
        decision: "approve",
        deployEnv: "default_and_socials",
        approvedVia: "test:owner",
      }),
    ).toMatchObject({ found: true, deployEnv: "default_and_socials" });
    const reply = await replyPromise;
    expect(reply.ok).toBe(true);
    expect(reply.env).toBe("default_and_socials");
    expect(
      verifyDeployApproval(reply.approval, broker.publicKeyPem, {
        repo: "example-org/example-repo",
        env: "socials",
        commitSha: bothSha,
        nowMs: FIXED_NOW + 1_000,
      }).ok,
    ).toBe(true);

    const nextReq2 = new Promise<string>((resolve) => pendingWaiters.push(resolve));
    const socialsReplyPromise = requestDeployApproval({
      deploy: authSocials.spec,
      cwd: worktree,
      jobId,
      socketPath,
      timeoutMs: 30_000,
    });
    const reqId2 = await nextReq2;
    expect(
      broker.resolveRequest(reqId2, {
        decision: "approve",
        deployEnv: "socials",
        setAuto: true,
      }).error,
    ).toContain("Auto-deploy is blocked");
    expect(
      broker.resolveRequest(reqId2, {
        decision: "approve",
        deployEnv: "socials",
        approvedVia: "test:owner",
      }),
    ).toMatchObject({ found: true, deployEnv: "socials" });
    const socialsReply = await socialsReplyPromise;
    expect(socialsReply.ok).toBe(true);
    expect(socialsReply.env).toBe("socials");
  });
});
