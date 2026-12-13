// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Real broker restarted on the same state dir: job-bound requests, decisions, and grants survive.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { canonicalProtectedDiffSha256, computeOsvWaiverKey } from "@t3tools/guard-protocol/digests";
import { parsePlanEntries } from "@t3tools/guard-protocol/plan";
import { protectedDiffDigest } from "@t3tools/ship-queue/houseGate";
import { createJob, updateJob } from "@t3tools/ship-queue/jobStore";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import type { GuardThreadNotice } from "./GuardThreadNotice.ts";

const cleanups: Array<() => Promise<void> | void> = [];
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

function rpc(
  socketPath: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const conn = NodeNet.createConnection({ path: socketPath });
    let buf = "";
    conn.on("error", reject);
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        conn.end();
        resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
      }
    });
    conn.once("connect", () => conn.write(`${JSON.stringify(payload)}\n`));
  });
}

const SUBMIT_PID = 5000;
const WORKER_PID = 7400;
const FIXED_NOW = Date.parse("2026-11-27T12:00:00.000Z");
const nowClock = { now: () => new Date(FIXED_NOW).toISOString() };

function bundleFor(branch: string, diff: string) {
  return {
    repo: "example-org/example-repo",
    branch,
    pr_or_issue: "",
    gates: [{ gate_id: "playbook", reason: "PLAYBOOK.md modified" }],
    protected_paths: ["PLAYBOOK.md"],
    protected_diff_sha256: canonicalProtectedDiffSha256(diff),
    body_sha256: "",
    commit_sha: "d".repeat(40),
  };
}

async function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_NOW);
  const dir = tempDir("guard-restart-");
  const queueRoot = tempDir("guard-restart-queue-");
  const worktree = tempDir("guard-restart-wt-");
  const socketPath = NodePath.join(dir, "guard.sock");
  const peer = { threadId: "thread-q", pid: SUBMIT_PID };
  const notices: Array<GuardThreadNotice> = [];
  const open = async () => {
    const broker = new GuardGrantBroker({
      socketPath,
      signingStateDir: dir,
      notifyThread: (notice) => notices.push(notice),
      resolvePeerThreadId: async () => ({
        verified: true,
        threadId: peer.threadId,
        peerPid: peer.pid,
      }),
      queueWorkerTrust: {
        queueRoot,
        isTrustedWorker: (pid) => pid === WORKER_PID,
        isTrustedSubmitter: (pid) => pid === SUBMIT_PID,
      },
    });
    await broker.start("linux");
    return broker;
  };
  let broker = await open();
  cleanups.push(() => broker.close());
  const restart = async () => {
    await broker.close();
    broker = await open();
    return broker;
  };
  const newJob = async (branch: string, bind = true) => {
    const bundle = bundleFor(branch, `diff --git a/PLAYBOOK.md\n+${branch}`);
    const jobId = createJob(
      queueRoot,
      {
        repo: "example-org/example-repo",
        primary: worktree,
        worktree,
        branch,
        base_branch: "main",
        remote: "origin",
        title: branch,
        head_sha: "d".repeat(40),
        action_digest: protectedDiffDigest(bundle),
      },
      "body\n",
      nowClock,
    ).id;
    if (bind) {
      Object.assign(peer, { threadId: "thread-q", pid: SUBMIT_PID });
      const bound = await rpc(socketPath, {
        v: 2,
        op: "bind_job",
        job_id: jobId,
        cwd: worktree,
        branch,
      });
      expect(bound.ok).toBe(true);
    }
    Object.assign(peer, { threadId: "", pid: WORKER_PID });
    const base = {
      v: 2,
      guard: "ship-queue",
      command: ["ship-queue", "submit", worktree, branch],
      cwd: worktree,
      job_id: jobId,
    };
    const request = () => rpc(socketPath, { ...base, op: "request", wait: false, bundle });
    const check = (extra: Record<string, unknown> = {}) =>
      rpc(socketPath, { ...base, op: "check", bundle, ...extra });
    const osv = (op: "request" | "check", advisories: ReadonlyArray<string>) =>
      rpc(socketPath, {
        ...base,
        op,
        ...(op === "request" ? { wait: false } : {}),
        osv_advisories: advisories,
      });
    return { jobId, bundle, request, check, osv };
  };
  return {
    dir,
    queueRoot,
    socketPath,
    peer,
    notices,
    restart,
    newJob,
    get broker() {
      return broker;
    },
  };
}

describe("guard approvals across a server restart", () => {
  it("keeps a job-bound pending request open with the same id and lets the owner approve it after restart", async () => {
    const env = await setup();
    const job = await env.newJob("feat/pending");
    const asked = await job.request();
    expect(asked).toMatchObject({ ok: true, queued: true });
    const requestId = String(asked.request_id);

    const broker = await env.restart();
    const statePath = NodePath.join(env.dir, "approval-state.json");
    expect(NodeFS.statSync(statePath).mode & 0o777).toBe(0o600);
    expect(broker.listPending().map((r) => r.requestId)).toEqual([requestId]);
    expect(broker.listPending()[0]).toMatchObject({ jobId: job.jobId, threadId: "thread-q" });
    expect(await job.check({ request_id: requestId })).toEqual({
      ok: false,
      request_status: "pending",
    });
    expect((await job.request()).request_id).toBe(requestId);
    expect(broker.listPending()).toHaveLength(1);

    expect(broker.resolveRequest(requestId, { decision: "approve" }).found).toBe(true);
    expect((await job.check({ request_id: requestId })).ok).toBe(true);
    expect(env.notices).toEqual([expect.objectContaining({ requestId, decision: "approved" })]);
  });

  it("lets the worker use an approval that landed before the restart", async () => {
    const env = await setup();
    const job = await env.newJob("feat/approved");
    const requestId = String((await job.request()).request_id);
    expect(env.broker.resolveRequest(requestId, { decision: "approve" }).found).toBe(true);

    await env.restart();
    expect((await job.check({ request_id: requestId })).ok).toBe(true);
    expect(env.notices).toEqual([expect.objectContaining({ requestId, decision: "approved" })]);
    expect((await job.check({ op: "use" })).ok).toBe(true);
    expect((await job.check({ op: "use" })).ok).toBe(false);
  });

  it("reports a denial made before the restart as a denial with the owner's reason", async () => {
    const env = await setup();
    const job = await env.newJob("feat/denied");
    const requestId = String((await job.request()).request_id);
    env.broker.resolveRequest(requestId, { decision: "deny", reason: "not this week" });

    await env.restart();
    expect(await job.check({ request_id: requestId })).toEqual({
      ok: false,
      request_status: "denied",
      reason: "not this week",
    });
  });

  it("answers unknown for a request id the broker does not know, and unbound for an unbound job", async () => {
    const env = await setup();
    const job = await env.newJob("feat/unknown");
    expect(await job.check({ request_id: "t3r_00000000000000000000" })).toEqual({
      ok: false,
      request_status: "unknown",
    });
    expect(await job.check({})).toEqual({ ok: false });

    const loose = await env.newJob("feat/unbound", false);
    expect(await loose.check({ request_id: "t3r_00000000000000000000" })).toMatchObject({
      ok: false,
      request_status: "unbound",
      error: "job is not bound to a verified thread",
    });
  });

  it("keeps a job-bound grant past the 15-minute TTL until the job ends", async () => {
    const env = await setup();
    const job = await env.newJob("feat/long");
    env.broker.resolveRequest(String((await job.request()).request_id), { decision: "approve" });

    vi.setSystemTime(FIXED_NOW + 60 * 60_000);
    await env.restart();
    expect((await job.check()).ok).toBe(true);

    expect((await job.check()).ok).toBe(true);

    updateJob(env.queueRoot, job.jobId, { state: "done" });
    expect(await job.check()).toMatchObject({ ok: false, error: "job is not open" });
  });

  const approveOsv = async (env: Awaited<ReturnType<typeof setup>>, branch: string) => {
    const advisories = ["GHSA-1111-2222-3333"];
    const osvJob = async () => {
      const job = await env.newJob(branch);
      updateJob(env.queueRoot, job.jobId, { action_digest: computeOsvWaiverKey(advisories) });
      return { ...job, osvCheck: () => job.osv("check", advisories) };
    };
    const first = await osvJob();
    const asked = await first.osv("request", advisories);
    expect(asked.ok).toBe(true);
    env.broker.resolveRequest(String(asked.request_id), { decision: "approve" });
    const retry = await osvJob();
    const end = (atMs: number) => {
      vi.setSystemTime(atMs);
      updateJob(env.queueRoot, first.jobId, {
        state: "failed",
        reason: "ci_failed",
        ended_at: new Date(atMs).toISOString(),
      });
    };
    return { first, end, retry };
  };

  it("keeps a job-bound OSV waiver while its job is open and for 30 minutes after it ends", async () => {
    const env = await setup();
    const { first, end, retry } = await approveOsv(env, "feat/osv-long");
    expect((await first.osvCheck()).ok).toBe(true);

    vi.setSystemTime(FIXED_NOW + 45 * 60_000);
    expect((await first.osvCheck()).ok).toBe(true);

    end(FIXED_NOW + 45 * 60_000);
    vi.setSystemTime(FIXED_NOW + 70 * 60_000);
    expect((await retry.osvCheck()).ok).toBe(true);
  });

  it("refuses a job-bound OSV waiver more than 30 minutes after its job ended", async () => {
    const env = await setup();
    const { end, retry } = await approveOsv(env, "feat/osv-ended");
    end(FIXED_NOW + 10 * 60_000);

    vi.setSystemTime(FIXED_NOW + 39 * 60_000);
    expect((await retry.osvCheck()).ok).toBe(true);
    vi.setSystemTime(FIXED_NOW + 41 * 60_000);
    expect((await retry.osvCheck()).ok).toBe(false);
  });

  it("keeps a plan grant for its stated lifetime across a restart", async () => {
    const env = await setup();
    const cwd = tempDir("guard-restart-plan-");
    Object.assign(env.peer, { threadId: "thread-p", pid: 6100 });
    const parsed = parsePlanEntries([{ guard: "git", command: ["git", "push", "origin", "x"] }]);
    if (!parsed.ok) throw new Error(parsed.error);
    const entry = parsed.entries[0]!;
    const asked = await rpc(env.socketPath, {
      v: 2,
      op: "request",
      wait: false,
      guard: "plan",
      command: entry.command,
      plan: parsed.entries,
      cwd,
    });
    expect(asked.ok).toBe(true);
    env.broker.resolveRequest(String(asked.request_id), { decision: "approve" });

    await env.restart();
    const check = () =>
      rpc(env.socketPath, { v: 2, op: "check", guard: "git", command: entry.command, cwd });
    expect((await check()).ok).toBe(true);
    vi.setSystemTime(FIXED_NOW + 31 * 60_000);
    expect((await check()).ok).toBe(false);
  });

  it("keeps a task grant for its stated lifetime across a restart", async () => {
    const env = await setup();
    const cwd = tempDir("guard-restart-task-");
    Object.assign(env.peer, { threadId: "thread-t", pid: 6200 });
    const asked = await rpc(env.socketPath, {
      v: 2,
      op: "request",
      wait: false,
      guard: "task",
      command: ["marscode-guard", "task-grant", "example-org/example-app"],
      cwd,
      task: {
        repo: "example-org/example-app",
        capabilities: ["fly-deploy"],
        targets: ["app-web"],
        env: "test",
        summary: "Deploy example-app to test",
        ttlMs: 30 * 60_000,
      },
    });
    expect(asked.ok).toBe(true);
    expect(
      env.broker.resolveRequest(String(asked.request_id), { decision: "approve", scope: "task" })
        .scope,
    ).toBe("task");

    await env.restart();
    const use = () =>
      rpc(env.socketPath, {
        v: 2,
        op: "check",
        guard: "fly-deploy",
        command: ["fly", "deploy", "-a", "app-web"],
        cwd,
        repo: "example-org/example-app",
        target: "app-web",
      });
    expect(await use()).toMatchObject({ ok: true, scope: "task" });
    expect((await env.broker.listActiveGrants()).map((g) => g.kind)).toContain("task_grant");
    vi.setSystemTime(FIXED_NOW + 31 * 60_000);
    expect((await use()).ok).toBe(false);
  });

  it("records a request that expired while the server was down as expired", async () => {
    const env = await setup();
    const job = await env.newJob("feat/downtime");
    const requestId = String((await job.request()).request_id);
    await env.broker.close();
    vi.setSystemTime(FIXED_NOW + 10 * 60_000);
    const broker = await env.restart();
    expect(broker.listPending()).toHaveLength(0);
    expect(await job.check({ request_id: requestId })).toMatchObject({
      ok: false,
      request_status: "expired",
    });
    expect(env.notices).toEqual([
      expect.objectContaining({ requestId, decision: "expired", threadId: "thread-q" }),
    ]);
  });

  it("starts empty when the state file is corrupt", async () => {
    const env = await setup();
    const job = await env.newJob("feat/corrupt");
    await job.request();
    await env.broker.close();
    NodeFS.writeFileSync(NodePath.join(env.dir, "approval-state.json"), "{not json", {
      mode: 0o600,
    });
    const broker = await env.restart();
    expect(broker.listPending()).toHaveLength(0);
  });
});
