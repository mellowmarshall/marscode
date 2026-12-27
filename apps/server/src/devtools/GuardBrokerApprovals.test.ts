// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Real broker on a temp socket: read-only checks, plan grants, thread notices, and job-bound queue-worker checks.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { checkGuardGrant, requestGuardGrant, useGuardGrant } from "@t3tools/guard-protocol/client";
import { argvSha256, canonicalProtectedDiffSha256 } from "@t3tools/guard-protocol/digests";
import { parsePlanEntries } from "@t3tools/guard-protocol/plan";
import type { GuardBrokerEvent } from "@t3tools/guard-protocol/protocol";
import { protectedDiffDigest } from "@t3tools/ship-queue/houseGate";
import { createJob } from "@t3tools/ship-queue/jobStore";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { GuardGrantBroker, type GuardThreadNotice } from "./GuardGrantBroker.ts";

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

/** The `ship-queue submit` process the tests treat as verified. */
const SUBMIT_PID = 5000;
/** Job freshness is checked against Date, so job tests pin it to one epoch. */
const FIXED_NOW = Date.parse("2026-11-27T12:00:00.000Z");
const nowClock = { now: () => new Date(FIXED_NOW).toISOString() };
function freezeDate(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_NOW);
}

interface Peer {
  threadId: string;
  pid: number;
}

async function startBroker(options?: {
  readonly queueRoot?: string;
  readonly trustedPids?: ReadonlySet<number>;
  readonly maxPreapproved?: number;
}) {
  const dir = tempDir("guard-approvals-");
  const socketPath = NodePath.join(dir, "guard.sock");
  const peer: Peer = { threadId: "thread-a", pid: 5000 };
  const notices: GuardThreadNotice[] = [];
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
      queueRoot: options?.queueRoot ?? NodePath.join(dir, "queue"),
      isTrustedWorker: (pid) => options?.trustedPids?.has(pid) === true,
      isTrustedSubmitter: (pid) => pid === SUBMIT_PID,
    },
    notifyThread: (notice) => notices.push(notice),
    ...(options?.maxPreapproved ? { maxPreapproved: options.maxPreapproved } : {}),
  });
  broker.subscribe((ev: GuardBrokerEvent) => {
    if (ev.type === "pending_added")
      for (const w of pendingWaiters.splice(0)) w(ev.request.requestId);
  });
  await broker.start("linux");
  cleanups.push(() => broker.close());
  const nextPending = () => new Promise<string>((resolve) => pendingWaiters.push(resolve));
  return { broker, socketPath, dir, peer, notices, nextPending };
}

describe("GuardGrantBroker owner approvals", () => {
  it("never consumes a grant on check or peek; only use does (v1 check stays single-use)", async () => {
    const { broker, socketPath, dir } = await startBroker();
    const command = ["git", "push", "--force-with-lease"];
    const q = (op: string, v = 2) =>
      rpc(socketPath, { v, op, guard: "git", command, cwd: dir, thread_id: "thread-a" });

    const req1 = await rpc(socketPath, {
      v: 2,
      op: "request",
      wait: false,
      guard: "git",
      command,
      cwd: dir,
      thread_id: "thread-a",
    });
    expect(req1.ok).toBe(true);
    expect(broker.resolveRequest(String(req1.request_id), { decision: "approve" }).found).toBe(
      true,
    );
    expect((await q("peek")).ok).toBe(true);
    expect((await q("check")).ok).toBe(true);
    expect((await q("check")).ok).toBe(true);
    const used = await q("use");
    expect(used.ok).toBe(true);
    expect(used.grant_id).toMatch(/^t3g_/);
    expect((await q("check")).ok).toBe(false);
    expect((await q("use")).ok).toBe(false);

    const req2 = await rpc(socketPath, {
      v: 2,
      op: "request",
      wait: false,
      guard: "git",
      command,
      cwd: dir,
      thread_id: "thread-a",
    });
    expect(req2.ok).toBe(true);
    expect(broker.resolveRequest(String(req2.request_id), { decision: "approve" }).found).toBe(
      true,
    );
    expect((await q("check", 1)).ok).toBe(true);
    expect((await q("check", 2)).ok).toBe(false);
  });

  it("approves a plan once; each listed command is usable once, in the same thread and cwd, until it expires", async () => {
    const { broker, socketPath, dir, peer, notices, nextPending } = await startBroker();
    const otherDir = tempDir("guard-approvals-other-");
    const plan = [
      ["gh", "repo", "rename", "example-repo-next", "-R", "example-org/example-repo"],
      ["gh", "api", "-X", "PATCH", "repos/example-org/example-repo-next", "-f", "has_wiki=false"],
    ];
    const pending = nextPending();
    const reply = rpc(socketPath, {
      v: 2,
      op: "request",
      guard: "plan",
      command: plan[0],
      plan,
      cwd: dir,
      proposed_reason: "rename the repo and turn off its wiki",
      refusal: "repo settings change: owner approval required",
    });
    const requestId = await pending;
    const listed = broker.listPending().find((r) => r.requestId === requestId);
    expect(listed?.plan).toEqual(
      plan.map((command) => ({ guard: "gh", command, argvSha256: argvSha256(command) })),
    );
    expect(listed?.bundleEligible).toBe(false);
    expect(broker.resolveRequest(requestId, { decision: "approve" }).found).toBe(true);
    const approved = await reply;
    expect(approved).toMatchObject({ ok: true, scope: "once", stored: true });
    // The waiting caller saw the decision, so no thread notice is sent.
    expect(notices).toEqual([]);

    const use = (command: ReadonlyArray<string>, cwd = dir, guard = "gh") =>
      rpc(socketPath, { v: 2, op: "use", guard, command, cwd });
    expect((await use(plan[0]!, otherDir)).ok).toBe(false);
    // Probe: an entry lifts only the guard it was approved for.
    expect((await use(plan[0]!, dir, "git")).ok).toBe(false);
    expect((await use(plan[0]!, dir, "ship-queue")).ok).toBe(false);
    peer.threadId = "thread-b";
    expect((await use(plan[0]!)).ok).toBe(false);
    peer.threadId = "thread-a";
    expect((await use(["gh", "repo", "delete", "example-org/example-repo"])).ok).toBe(false);
    const first = await use(plan[0]!);
    expect(first).toMatchObject({ ok: true, reason: "rename the repo and turn off its wiki" });
    expect((await use(plan[0]!)).ok).toBe(false);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31 * 60 * 1000);
    expect((await use(plan[1]!)).ok).toBe(false);
  });

  it("refuses plans that would stand in for bundle-gated guards, and counts plan entries against the grant cap", async () => {
    const { broker, socketPath, dir, nextPending } = await startBroker({ maxPreapproved: 2 });
    const submitCmd = ["ship-queue", "submit", dir, "feat/x"];
    const ask = (plan: unknown, command: ReadonlyArray<string>) =>
      rpc(socketPath, {
        v: 2,
        op: "request",
        wait: false,
        guard: "plan",
        command,
        plan,
        cwd: dir,
        proposed_reason: "ship it without the diff approval",
        refusal: "x",
      });
    expect(await ask([submitCmd], submitCmd)).toMatchObject({ ok: false });
    expect(await ask([{ guard: "ship-queue", command: submitCmd }], submitCmd)).toMatchObject({
      ok: false,
      error: "a plan cannot approve ship-queue; it needs its own approval",
    });
    expect(
      await ask([{ guard: "playbook", command: ["playbook", "check"] }], ["playbook", "check"]),
    ).toMatchObject({
      ok: false,
    });

    const three = [
      ["gh", "repo", "edit", "example-org/example-repo", "-d", "a"],
      ["gh", "repo", "edit", "example-org/example-repo", "-d", "b"],
      ["gh", "repo", "edit", "example-org/example-repo", "-d", "c"],
    ];
    const pending = nextPending();
    expect(await ask(three, three[0]!)).toMatchObject({ ok: true, queued: true });
    broker.resolveRequest(await pending, { decision: "approve" });
    expect(
      (await rpc(socketPath, { v: 2, op: "check", guard: "gh", command: three[0], cwd: dir })).ok,
    ).toBe(false);
  });

  it("tells the requesting thread when the owner approves or denies and nobody is waiting", async () => {
    const { broker, socketPath, dir, notices, nextPending } = await startBroker();
    const ask = async (command: ReadonlyArray<string>) => {
      const pending = nextPending();
      const queued = await rpc(socketPath, {
        v: 2,
        op: "request",
        wait: false,
        store_grant: true,
        guard: "gh",
        command,
        cwd: dir,
        proposed_reason: "owner wants the repo renamed",
        refusal: "repo settings change",
      });
      expect(queued).toMatchObject({ ok: true, queued: true });
      return pending;
    };

    const renameCmd = ["gh", "repo", "rename", "next", "-R", "example-org/example-repo"];
    broker.resolveRequest(await ask(renameCmd), { decision: "approve" });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ threadId: "thread-a", decision: "approved" });
    expect(notices[0]!.text).toContain("Re-run once now");
    expect(notices[0]!.text).toContain("gh repo rename next -R example-org/example-repo");
    expect(
      (await rpc(socketPath, { v: 2, op: "use", guard: "gh", command: renameCmd, cwd: dir })).ok,
    ).toBe(true);

    const deleteCmd = ["gh", "repo", "delete", "example-org/example-repo"];
    broker.resolveRequest(await ask(deleteCmd), { decision: "deny", reason: "not this repo" });
    expect(notices[1]).toMatchObject({ threadId: "thread-a", decision: "denied" });
    expect(notices[1]!.text).toContain("not this repo");
    expect(
      (await rpc(socketPath, { v: 2, op: "use", guard: "gh", command: deleteCmd, cwd: dir })).ok,
    ).toBe(false);
  });

  it("lets a trusted queue worker check grants only for its job's thread, worktree, branch, and digest", async () => {
    freezeDate();
    const queueRoot = tempDir("guard-approvals-queue-");
    const worktree = tempDir("guard-approvals-wt-");
    const workerPid = 7100;
    const { broker, socketPath, peer, nextPending } = await startBroker({
      queueRoot,
      trustedPids: new Set([workerPid]),
    });
    const branch = "feat/74-guards";
    const bundle = {
      repo: "example-org/example-repo",
      branch,
      pr_or_issue: "",
      gates: [{ gate_id: "playbook", reason: "PLAYBOOK.md modified" }],
      protected_paths: ["PLAYBOOK.md"],
      protected_diff_sha256: canonicalProtectedDiffSha256("diff --git a/PLAYBOOK.md\n+rule"),
      body_sha256: "",
      commit_sha: "b".repeat(40),
    };
    const digest = protectedDiffDigest(bundle);
    const job = (threadId: string, actionDigest = digest) =>
      createJob(
        queueRoot,
        {
          repo: "example-org/example-repo",
          primary: worktree,
          worktree,
          branch,
          base_branch: "main",
          remote: "origin",
          title: "guards",
          head_sha: "b".repeat(40),
          thread_id: threadId,
          action_digest: actionDigest,
        },
        "body\n",
        nowClock,
      ).id;
    const command = ["ship-queue", "submit", worktree, branch];
    // What `ship-queue submit` does after creating the job: bind it as the verified submitter.
    const bindAs = async (threadId: string, jobId: string, at = worktree, pid = SUBMIT_PID) => {
      const saved = { ...peer };
      Object.assign(peer, { threadId, pid });
      const reply = await rpc(socketPath, { v: 2, op: "bind_job", job_id: jobId, cwd: at, branch });
      Object.assign(peer, saved);
      return reply;
    };
    const boundJob = async (threadId: string, actionDigest = digest) => {
      const id = job(threadId, actionDigest);
      expect((await bindAs(threadId, id)).ok).toBe(true);
      return id;
    };

    // The owner approves the bundle for the requesting thread.
    peer.threadId = "thread-q";
    const pending = nextPending();
    const approval = rpc(socketPath, {
      v: 2,
      op: "request",
      guard: "ship-queue",
      command,
      cwd: worktree,
      bundle,
      refusal: "protected diff",
    });
    const resolved = broker.resolveRequest(await pending, { decision: "approve", scope: "bundle" });
    expect(await resolved.persisted).toBe(true);
    expect((await approval).scope).toBe("bundle");

    // The detached worker has no thread in its process tree.
    peer.threadId = "";
    peer.pid = workerPid;
    const check = (jobId: string, op = "check", extra: Record<string, unknown> = {}) =>
      rpc(socketPath, {
        v: 2,
        op,
        guard: "ship-queue",
        command,
        cwd: worktree,
        bundle,
        job_id: jobId,
        ...extra,
      });

    const good = await boundJob("thread-q");
    expect(await check(good)).toMatchObject({ ok: true, scope: "bundle", thread_id: "thread-q" });
    expect(await check(good, "use")).toMatchObject({ ok: true, scope: "bundle" });
    expect(
      (
        await rpc(socketPath, {
          v: 2,
          op: "check",
          guard: "ship-queue",
          command,
          cwd: worktree,
          bundle,
        })
      ).ok,
    ).toBe(false);

    expect((await check(await boundJob("thread-other"))).ok).toBe(false);
    expect(await check(job("thread-q"))).toMatchObject({
      ok: false,
      error: "job is not bound to a verified thread",
    });
    // Probe: the job file is agent-writable. Bound to thread-other, edited to claim thread-q.
    const edited = await boundJob("thread-other");
    const jobFile = NodePath.join(queueRoot, "jobs", edited, "job.json");
    const record = JSON.parse(NodeFS.readFileSync(jobFile, "utf8")) as Record<string, unknown>;
    NodeFS.writeFileSync(jobFile, JSON.stringify({ ...record, thread_id: "thread-q" }));
    expect((await check(edited)).ok).toBe(false);
    // A binding is first-write-wins: another thread cannot take it over, and no thread cannot bind.
    expect(await bindAs("thread-q", edited)).toMatchObject({
      ok: false,
      error: "job is already bound",
    });
    expect(await bindAs("", job("thread-q"))).toMatchObject({
      ok: false,
      error: "binding a job requires a verified thread",
    });
    // Probes: another thread's agent process pre-binds a fresh job, or a guessed id.
    expect(await bindAs("thread-evil", job("thread-q"), worktree, 6000)).toMatchObject({
      ok: false,
      error: "caller is not this job's ship-queue submit",
    });
    expect(await bindAs("thread-evil", "99999")).toMatchObject({
      ok: false,
      error: "job is not open",
    });
    const stale = createJob(
      queueRoot,
      {
        repo: "example-org/example-repo",
        primary: worktree,
        worktree,
        branch,
        base_branch: "main",
        remote: "origin",
        title: "old",
        head_sha: "b".repeat(40),
      },
      "body\n",
      { now: () => new Date(FIXED_NOW - 5 * 60_000).toISOString() },
    ).id;
    expect(await bindAs("thread-q", stale)).toMatchObject({
      ok: false,
      error: "job was not just submitted",
    });
    expect(await bindAs("thread-q", job("thread-q"), "/home/dev/other")).toMatchObject({
      ok: false,
      error: "bind does not match the job's worktree and branch",
    });
    const moved = await boundJob("thread-q");
    NodeFS.writeFileSync(
      NodePath.join(queueRoot, "jobs", moved, "job.json"),
      JSON.stringify({ ...record, id: moved, thread_id: "thread-q", branch: "feat/other" }),
    );
    expect(await check(moved)).toMatchObject({
      ok: false,
      error: "job record does not match its verified binding",
    });
    expect(await check(await boundJob("thread-q", "0".repeat(64)))).toMatchObject({
      ok: false,
      error: "protected diff digest does not match the job",
    });
    expect(
      await check(good, "check", { command: ["ship-queue", "submit", "/home/dev/other", branch] }),
    ).toMatchObject({
      ok: false,
      error: "grant check does not match the job's worktree and branch",
    });
    // A verified worker opens the owner's window for its own job, in the job's thread. A thread
    // that already holds the approval gets it back and no window opens.
    expect(await check(good, "request", { refusal: "x", wait: false })).toMatchObject({
      ok: true,
      scope: "bundle",
    });
    expect(broker.listPending()).toEqual([]);
    const unapproved = await boundJob("thread-new");
    peer.threadId = "";
    peer.pid = workerPid;
    expect(await check(unapproved, "request", { refusal: "x", wait: false })).toMatchObject({
      ok: true,
      queued: true,
    });
    expect(broker.listPending().map((r) => [r.guard, r.threadId])).toEqual([
      ["ship-queue", "thread-new"],
    ]);
    expect(await check(good, "check", { thread_id: "thread-other" })).toMatchObject({
      ok: false,
      error: "thread_id does not match caller process",
    });
    peer.pid = 7200;
    expect(await check(good)).toMatchObject({
      ok: false,
      error: "caller is not a trusted ship-queue worker",
    });
  });

  it("never evicts job bindings: a flood is refused at the cap and earlier bindings stay", async () => {
    freezeDate();
    const queueRoot = tempDir("guard-approvals-flood-");
    const worktree = tempDir("guard-approvals-flood-wt-");
    const { socketPath, peer } = await startBroker({ queueRoot });
    peer.pid = SUBMIT_PID;
    const newJob = () =>
      createJob(
        queueRoot,
        {
          repo: "example-org/example-repo",
          primary: worktree,
          worktree,
          branch: "feat/flood",
          base_branch: "main",
          remote: "origin",
          title: "flood",
          head_sha: "c".repeat(40),
        },
        "body\n",
        nowClock,
      ).id;
    const bind = (id: string) =>
      rpc(socketPath, { v: 2, op: "bind_job", job_id: id, cwd: worktree, branch: "feat/flood" });
    const first = newJob();
    expect((await bind(first)).ok).toBe(true);
    for (let i = 1; i < 1024; i += 1) expect((await bind(newJob())).ok).toBe(true);
    expect(await bind(newJob())).toMatchObject({ ok: false, error: "too many job bindings" });
    expect(await bind(first)).toMatchObject({ ok: false, error: "job is already bound" });
  });
  it("binds approvals to the exact argv while only the redacted argv crosses the socket", async () => {
    const { broker, socketPath, dir, nextPending } = await startBroker();
    const withSecret = (secret: string, branch = "feat/x") => [
      "git",
      "push",
      `https://bot:${secret}@github.com/example-org/example-repo.git`,
      branch,
    ];
    const common = { cwd: dir, socketPath, threadId: "thread-a" };

    // A plan approval covers the exact argv: the same command with another secret misses.
    const parsed = parsePlanEntries([withSecret("s3cret-one")]);
    if (!parsed.ok) throw new Error(parsed.error);
    let pending = nextPending();
    const planReply = requestGuardGrant({
      ...common,
      guard: "plan",
      command: withSecret("s3cret-one"),
      plan: parsed.entries,
      refusal: "push with a credential",
      proposedReason: "push the release branch once",
    });
    const planId = await pending;
    const shown = JSON.stringify(broker.listPending().find((r) => r.requestId === planId));
    expect(shown).toContain("<redacted>");
    expect(shown).not.toContain("s3cret-one");
    broker.resolveRequest(planId, { decision: "approve" });
    expect((await planReply).ok).toBe(true);
    expect(
      (await useGuardGrant({ ...common, guard: "git", command: withSecret("s3cret-two") })).ok,
    ).toBe(false);
    expect(
      (await useGuardGrant({ ...common, guard: "git", command: withSecret("s3cret-one") })).ok,
    ).toBe(true);

    // The same holds for a stored once grant.
    pending = nextPending();
    const onceReply = requestGuardGrant({
      ...common,
      guard: "git",
      command: withSecret("s3cret-one"),
      refusal: "push with a credential",
      proposedReason: "push it once",
      storeGrant: true,
    });
    broker.resolveRequest(await pending, { decision: "approve" });
    expect((await onceReply).ok).toBe(true);
    expect(
      (await useGuardGrant({ ...common, guard: "git", command: withSecret("s3cret-two") })).ok,
    ).toBe(false);
    expect(
      (await useGuardGrant({ ...common, guard: "git", command: withSecret("s3cret-one") })).ok,
    ).toBe(true);

    // Probe: a hand-made request cannot show one argv and carry another's digest.
    const raw = (command: ReadonlyArray<string>, digest: string) =>
      rpc(socketPath, {
        v: 2,
        op: "request",
        wait: false,
        store_grant: true,
        guard: "git",
        command,
        argv_sha256: digest,
        cwd: dir,
        refusal: "x",
        proposed_reason: "looks harmless",
      });
    expect(
      await raw(["git", "push", "origin", "feat/x"], argvSha256(["git", "push", "origin", "main"])),
    ).toMatchObject({ ok: false, error: "argv_sha256 mismatch" });
    pending = nextPending();
    const shownFeat = [
      "git",
      "push",
      "https://<redacted>@github.com/example-org/example-repo.git",
      "feat/x",
    ];
    expect(await raw(shownFeat, argvSha256(withSecret("s3cret-one", "main")))).toMatchObject({
      ok: true,
      queued: true,
    });
    broker.resolveRequest(await pending, { decision: "approve" });
    expect(
      (await useGuardGrant({ ...common, guard: "git", command: withSecret("s3cret-one", "main") }))
        .ok,
    ).toBe(false);
  });

  it("never lets a once grant satisfy a job-bound worker check", async () => {
    freezeDate();
    const queueRoot = tempDir("guard-approvals-once-");
    const worktree = tempDir("guard-approvals-once-wt-");
    const workerPid = 7300;
    const { broker, socketPath, peer } = await startBroker({
      queueRoot,
      trustedPids: new Set([workerPid]),
    });
    const branch = "feat/once";
    const bundle = {
      repo: "example-org/example-repo",
      branch,
      pr_or_issue: "",
      gates: [{ gate_id: "playbook", reason: "PLAYBOOK.md modified" }],
      protected_paths: ["PLAYBOOK.md"],
      protected_diff_sha256: canonicalProtectedDiffSha256("diff --git a/PLAYBOOK.md\n+rule"),
      body_sha256: "",
      commit_sha: "d".repeat(40),
    };
    const jobId = createJob(
      queueRoot,
      {
        repo: "example-org/example-repo",
        primary: worktree,
        worktree,
        branch,
        base_branch: "main",
        remote: "origin",
        title: "once",
        head_sha: "d".repeat(40),
        action_digest: protectedDiffDigest(bundle),
      },
      "body\n",
      nowClock,
    ).id;
    Object.assign(peer, { threadId: "thread-q", pid: SUBMIT_PID });
    expect(
      (await rpc(socketPath, { v: 2, op: "bind_job", job_id: jobId, cwd: worktree, branch })).ok,
    ).toBe(true);
    const command = ["ship-queue", "submit", worktree, branch];
    const reqOnce = await rpc(socketPath, {
      v: 2,
      op: "request",
      wait: false,
      guard: "ship-queue",
      command,
      cwd: worktree,
    });
    expect(reqOnce.ok).toBe(true);
    expect(broker.resolveRequest(String(reqOnce.request_id), { decision: "approve" }).found).toBe(
      true,
    );
    const ask = (extra: Record<string, unknown>) =>
      rpc(socketPath, {
        v: 2,
        op: "check",
        guard: "ship-queue",
        command,
        cwd: worktree,
        bundle,
        ...extra,
      });
    // The submitting thread itself may see the once grant; the job's worker may not.
    expect((await ask({})).ok).toBe(true);
    Object.assign(peer, { threadId: "", pid: workerPid });
    expect((await ask({ job_id: jobId })).ok).toBe(false);
    expect((await ask({ job_id: jobId, op: "use" })).ok).toBe(false);
  });

  it("upgrades an eligible single-command refusal to a worktree-scoped 30m task grant and isolates sibling worktrees", async () => {
    const { broker, socketPath, dir, nextPending } = await startBroker();
    const wtA = NodePath.join(dir, "wt-a");
    const wtB = NodePath.join(dir, "wt-b");
    NodeFS.mkdirSync(NodePath.join(wtA, ".git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(wtB, ".git"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(wtA, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:example-org/example-app.git\n',
    );

    const pending = nextPending();
    // Even if caller supplies a spoofed repo name, server-resolved origin remote wins.
    const reply = rpc(socketPath, {
      v: 2,
      op: "request",
      guard: "fly-deploy",
      command: ["fly", "deploy", "-a", "demo-api"],
      cwd: wtA,
      repo: "spoofed-org/other-app",
      proposed_reason: "deploy demo-api to staging",
      refusal: "fly deploy requires owner approval",
    });
    const reqId = await pending;
    const req = broker.listPending().find((p) => p.requestId === reqId);
    expect(req?.taskUpgradeEligible).toBe(true);

    const resolved = broker.resolveRequest(reqId, {
      decision: "approve",
      scope: "task",
      reason: "approved for this worktree",
    });
    expect(resolved.found).toBe(true);
    expect(resolved.scope).toBe("task");
    expect((await reply).ok).toBe(true);

    // Follow-up command in same worktree succeeds without another prompt.
    const followUp = await rpc(socketPath, {
      v: 2,
      op: "use",
      guard: "fly-deploy",
      command: ["fly", "status", "-a", "demo-api"],
      cwd: wtA,
      repo: "example-org/example-app",
    });
    expect(followUp.ok).toBe(true);
    expect(followUp.scope).toBe("task");

    // Sibling worktree in same repo is isolated and refused.
    const otherWt = await rpc(socketPath, {
      v: 2,
      op: "check",
      guard: "fly-deploy",
      command: ["fly", "status", "-a", "demo-api"],
      cwd: wtB,
      repo: "example-org/example-app",
    });
    expect(otherWt.ok).toBe(false);
  });

  it("reuses approved OSV waivers across PR retries for the same advisory set and revokes on job_merged", async () => {
    freezeDate();
    const workerPid = 9500;
    const queueRoot = tempDir("guard-osv-queue-");
    const { broker, socketPath, dir, peer, nextPending } = await startBroker({
      queueRoot,
      trustedPids: new Set([workerPid]),
    });
    const worktree = NodePath.join(dir, "wt-osv");
    NodeFS.mkdirSync(worktree, { recursive: true });
    const advisories = ["GHSA-1111-2222-3333", "CVE-2026-0001"];
    const { computeOsvWaiverKey } = await import("@t3tools/guard-protocol/digests");
    const waiverDigest = computeOsvWaiverKey(advisories);
    const makeShipJob = () =>
      createJob(
        queueRoot,
        {
          repo: "example-org/example-repo",
          primary: worktree,
          worktree,
          branch: "feat/osv-retry",
          base_branch: "main",
          remote: "origin",
          title: "osv retry",
          head_sha: "e".repeat(40),
          action_digest: waiverDigest,
        },
        "body\n",
        nowClock,
      ).id;

    const job1 = makeShipJob();
    const job2 = makeShipJob();
    Object.assign(peer, { threadId: "thread-osv", pid: SUBMIT_PID });
    expect(
      (
        await rpc(socketPath, {
          v: 2,
          op: "bind_job",
          job_id: job1,
          cwd: worktree,
          branch: "feat/osv-retry",
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await rpc(socketPath, {
          v: 2,
          op: "bind_job",
          job_id: job2,
          cwd: worktree,
          branch: "feat/osv-retry",
        })
      ).ok,
    ).toBe(true);

    Object.assign(peer, { threadId: "", pid: workerPid });
    const command = ["ship-queue", "submit", worktree, "feat/osv-retry"];
    const pending = nextPending();
    const req1 = await rpc(socketPath, {
      v: 2,
      op: "request",
      wait: false,
      guard: "ship-queue",
      command,
      cwd: worktree,
      job_id: job1,
      osv_advisories: advisories,
      refusal: "unwaived OSV advisories",
    });
    expect(req1.ok).toBe(true);
    broker.resolveRequest(await pending, { decision: "approve", reason: "waive for PR" });

    // Job 1 consumes (does not delete reusable waiver) and Job 2 retry immediately reuses it!
    expect(
      (
        await rpc(socketPath, {
          v: 2,
          op: "use",
          guard: "ship-queue",
          command,
          cwd: worktree,
          job_id: job1,
          osv_advisories: advisories,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await rpc(socketPath, {
          v: 2,
          op: "use",
          guard: "ship-queue",
          command,
          cwd: worktree,
          job_id: job2,
          osv_advisories: advisories,
        })
      ).ok,
    ).toBe(true);

    // Negative security checks (P0): an approved OSV waiver NEVER authorizes other guards,
    // non-worker callers, or a different branch/command even with the same advisory list.
    Object.assign(peer, { threadId: "thread-osv", pid: SUBMIT_PID });
    const otherGuard = await rpc(socketPath, {
      v: 2,
      op: "use",
      guard: "git",
      command: ["git", "push", "--force"],
      cwd: worktree,
      osv_advisories: advisories,
    });
    expect(otherGuard.ok).toBe(false);
    expect(otherGuard.error).toContain("ship-queue");

    const agentNoJob = await rpc(socketPath, {
      v: 2,
      op: "use",
      guard: "ship-queue",
      command,
      cwd: worktree,
      osv_advisories: advisories,
    });
    expect(agentNoJob.ok).toBe(false);

    const otherBranchJob = createJob(
      queueRoot,
      {
        repo: "example-org/example-repo",
        primary: worktree,
        worktree,
        branch: "feat/different-branch",
        base_branch: "main",
        remote: "origin",
        title: "other branch",
        head_sha: "f".repeat(40),
        action_digest: waiverDigest,
      },
      "body\n",
      nowClock,
    ).id;
    expect(
      (
        await rpc(socketPath, {
          v: 2,
          op: "bind_job",
          job_id: otherBranchJob,
          cwd: worktree,
          branch: "feat/different-branch",
        })
      ).ok,
    ).toBe(true);
    Object.assign(peer, { threadId: "", pid: workerPid });
    const otherBranchCheck = await rpc(socketPath, {
      v: 2,
      op: "check",
      guard: "ship-queue",
      command: ["ship-queue", "submit", worktree, "feat/different-branch"],
      cwd: worktree,
      job_id: otherBranchJob,
      osv_advisories: advisories,
    });
    expect(otherBranchCheck.ok).toBe(false);

    // Merge revokes the OSV waiver for this worktree immediately.
    const { updateJob } = await import("@t3tools/ship-queue/jobStore");
    updateJob(queueRoot, job2, { merge_exit: 0, pr: 123 });
    const merged = await rpc(socketPath, { v: 2, op: "job_merged", job_id: job2 });
    expect(merged.ok).toBe(true);
    expect(merged.revoked).toBeGreaterThanOrEqual(1);

    // New job after merge is no longer waived.
    const job3 = makeShipJob();
    Object.assign(peer, { threadId: "thread-osv", pid: SUBMIT_PID });
    expect(
      (
        await rpc(socketPath, {
          v: 2,
          op: "bind_job",
          job_id: job3,
          cwd: worktree,
          branch: "feat/osv-retry",
        })
      ).ok,
    ).toBe(true);
    Object.assign(peer, { threadId: "", pid: workerPid });
    expect(
      (
        await rpc(socketPath, {
          v: 2,
          op: "check",
          guard: "ship-queue",
          command,
          cwd: worktree,
          job_id: job3,
          osv_advisories: advisories,
        })
      ).ok,
    ).toBe(false);
  });

  it("routes detached same-UID blocking once requests to system-override, rejects wait=false/spoof, and cleans up on disconnect", async () => {
    const { broker, socketPath, dir, peer, nextPending } = await startBroker();
    Object.assign(peer, { threadId: "", pid: 4444 });

    // Non-blocking wait=false is still refused for detached callers (no stored grants without thread_id).
    const nonBlocking = await rpc(socketPath, {
      v: 2,
      op: "request",
      wait: false,
      guard: "gh",
      command: ["gh", "pr", "comment", "1", "--body", "hi"],
      cwd: dir,
      proposed_reason: "detached non-blocking attempt",
    });
    expect(nonBlocking.ok).toBe(false);
    expect(nonBlocking.error).toContain("verified thread_id");

    // Forged thread_id is rejected.
    const spoofed = await rpc(socketPath, {
      v: 2,
      op: "request",
      wait: true,
      guard: "gh",
      command: ["gh", "pr", "comment", "1", "--body", "hi"],
      cwd: dir,
      thread_id: "stolen-thread",
      proposed_reason: "spoof attempt",
    });
    expect(spoofed.ok).toBe(false);

    // Blocking once request routes to system-override and approves cleanly without storing a reusable grant.
    const pending1 = nextPending();
    const blocking = rpc(socketPath, {
      v: 2,
      op: "request",
      wait: true,
      guard: "gh",
      command: ["gh", "pr", "comment", "1", "--body", "hi"],
      cwd: dir,
      session: "external-cli",
      proposed_reason: "detached agent posting comment",
    });
    const reqId1 = await pending1;
    const req1 = broker.listPending().find((p) => p.requestId === reqId1);
    expect(req1?.threadId).toBe("");
    expect(req1?.session).toBe("system-override");
    expect(req1?.taskUpgradeEligible).toBeUndefined();
    broker.resolveRequest(reqId1, { decision: "approve", reason: "approved detached once" });
    const reply1 = await blocking;
    expect(reply1.ok).toBe(true);
    expect(reply1.scope).toBe("once");

    // Disconnecting a detached waiter removes the pending modal immediately.
    const pending2 = nextPending();
    const sock = NodeNet.createConnection(socketPath);
    await new Promise<void>((resolve) => sock.once("connect", resolve));
    sock.write(
      `${JSON.stringify({
        v: 2,
        op: "request",
        wait: true,
        guard: "gh",
        command: ["gh", "pr", "comment", "2", "--body", "bye"],
        cwd: dir,
        proposed_reason: "detached disconnect test",
      })}\n`,
    );
    const reqId2 = await pending2;
    expect(broker.listPending().some((p) => p.requestId === reqId2)).toBe(true);
    const resolvedEv = new Promise<void>((resolve) => {
      const unsub = broker.subscribe((ev) => {
        if (ev.type === "pending_resolved" && ev.requestId === reqId2) {
          unsub();
          resolve();
        }
      });
    });
    sock.destroy();
    await resolvedEv;
    expect(broker.listPending().some((p) => p.requestId === reqId2)).toBe(false);
  });

  it("returns expires_at on non-blocking request and thread-scoped pending/denied request_status on check", async () => {
    const { broker, socketPath, dir, peer, nextPending } = await startBroker();
    peer.threadId = "thread-owner";
    const requested = await requestGuardGrant({
      guard: "ship-queue",
      command: ["ship-queue", "submit", dir, "feat/test"],
      cwd: dir,
      refusal: "protected diff: .github/workflows/ci.yml",
      wait: false,
      socketPath,
    });
    expect(requested.ok).toBe(true);
    expect(requested.queued).toBe(true);
    expect(requested.requestId).toMatch(/^t3r_/);
    expect(Number.isFinite(Date.parse(requested.expiresAt ?? ""))).toBe(true);

    const pendingCheck = await checkGuardGrant({
      guard: "ship-queue",
      command: ["ship-queue", "submit", dir, "feat/test"],
      cwd: dir,
      requestId: requested.requestId,
      socketPath,
    });
    expect(pendingCheck.ok).toBe(false);
    expect(pendingCheck.requestStatus).toBe("pending");

    broker.resolveRequest(requested.requestId!, {
      decision: "deny",
      reason: "rejected in modal",
    });

    const deniedCheck = await checkGuardGrant({
      guard: "ship-queue",
      command: ["ship-queue", "submit", dir, "feat/test"],
      cwd: dir,
      requestId: requested.requestId,
      socketPath,
    });
    expect(deniedCheck.ok).toBe(false);
    expect(deniedCheck.requestStatus).toBe("denied");
    expect(deniedCheck.reason).toBe("rejected in modal");

    // Another thread must not probe this thread's request_id status.
    peer.threadId = "thread-other";
    const isolated = await checkGuardGrant({
      guard: "ship-queue",
      command: ["ship-queue", "submit", dir, "feat/test"],
      cwd: dir,
      requestId: requested.requestId,
      socketPath,
    });
    expect(isolated.ok).toBe(false);
    expect(isolated.requestStatus).toBeUndefined();

    // An unthreaded caller (threadId: "") must not probe detached requests by request_id.
    peer.threadId = "";
    const detachedPending = nextPending();
    const detachedReply = requestGuardGrant({
      guard: "gh",
      command: ["gh", "pr", "comment", "99", "--body", "hi"],
      cwd: dir,
      refusal: "gh requires approval",
      proposedReason: "detached comment",
      wait: true,
      socketPath,
    });
    const detachedId = await detachedPending;
    const probePending = await checkGuardGrant({
      guard: "gh",
      command: ["gh", "pr", "comment", "99", "--body", "hi"],
      cwd: dir,
      requestId: detachedId,
      socketPath,
    });
    expect(probePending.ok).toBe(false);
    expect(probePending.requestStatus).toBeUndefined();

    broker.resolveRequest(detachedId, { decision: "deny", reason: "internal deny" });
    await detachedReply;
    const probeDenied = await checkGuardGrant({
      guard: "gh",
      command: ["gh", "pr", "comment", "99", "--body", "hi"],
      cwd: dir,
      requestId: detachedId,
      socketPath,
    });
    expect(probeDenied.ok).toBe(false);
    expect(probeDenied.requestStatus).toBeUndefined();
  });
});
