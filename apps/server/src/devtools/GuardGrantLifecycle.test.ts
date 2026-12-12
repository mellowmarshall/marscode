// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- End-to-end PR bundle grant lifecycle: 24h TTL, reuse across retries, duplicate superseding, and automatic revocation on ship-queue merge.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import {
  bindGuardJob,
  notifyGuardJobMerged,
  requestGuardGrant,
} from "@t3tools/guard-protocol/client";
import { normalizeRepoSlug } from "@t3tools/guard-protocol/digests";
import { BUNDLE_GRANT_MAX_AGE_MS } from "@t3tools/guard-protocol/signing";
import { defaultDeps } from "@t3tools/ship-queue/cli";
import {
  makeGuardMergedHook,
  makeGuardProtocolGuard,
  protectedDiffDigest,
} from "@t3tools/ship-queue/houseGate";
import {
  createJob,
  endJob,
  failJob,
  readJob,
  readLog,
  registerWatcher,
  updateJob,
} from "@t3tools/ship-queue/jobStore";
import { submitJob } from "@t3tools/ship-queue/submit";
import type { ShipForge, ShipQueueDeps } from "@t3tools/ship-queue/types";
import { runJob } from "@t3tools/ship-queue/worker";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, describe, expect, vi } from "vite-plus/test";

import * as GuardGrants from "../persistence/GuardGrants.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { reconcileMergedShipQueueGrants } from "./GuardMergeInvalidator.ts";

const FIXED_NOW = Date.parse("2026-11-28T12:00:00.000Z");
const SELF = { pid: process.pid, startTicks: "1" };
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

function initGitFixture(dir: string, branch: string) {
  const remote = NodePath.join(dir, "remotes", "example-org", "example-repo.git");
  NodeFS.mkdirSync(remote, { recursive: true });
  git(remote, ["init", "-q", "--bare", "-b", "main"]);
  const primary = NodePath.join(dir, "example-repo");
  git(dir, ["clone", "-q", remote, primary]);
  git(primary, ["config", "ship-queue.repo", normalizeRepoSlug(remote)]);
  NodeFS.writeFileSync(NodePath.join(primary, "README.md"), "# example\n");
  git(primary, ["add", "README.md"]);
  git(primary, ["commit", "-q", "-m", "init"]);
  git(primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  git(primary, ["remote", "set-head", "origin", "main"]);
  const wt = NodePath.join(dir, branch.replace(/\//g, "-"));
  git(primary, ["worktree", "add", "-q", "-b", branch, wt, "origin/main"]);
  NodeFS.mkdirSync(NodePath.join(wt, "host-guards"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(wt, "host-guards", "exceptions.json"), '{"repos":{}}\n');
  git(wt, ["add", "-A"]);
  git(wt, ["commit", "-q", "-m", "add protected diff"]);
  return { remote, primary, wt };
}

describe("PR bundle grant lifecycle (#147)", () => {
  it.effect(
    "sets a 24h TTL, reuses across retries, and revokes immediately when ship-queue merges",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["Date"] });
        let nowMs = FIXED_NOW;
        vi.setSystemTime(nowMs);
        const clock = { now: () => new Date(nowMs).toISOString() };

        const repo = yield* GuardGrants.GuardGrantsRepository;
        const persistence = yield* GuardGrants.makeGuardBundlePersistenceEffect(repo);

        const dir = tempDir("guard-lifecycle-");
        const queueRoot = NodePath.join(dir, "queue");
        NodeFS.mkdirSync(queueRoot, { recursive: true });
        const socketPath = NodePath.join(dir, "guard.sock");
        const branch = "feat/147-lifecycle";
        const { wt } = initGitFixture(dir, branch);

        const peer = { threadId: "thread-147", pid: 9100 };
        const broker = new GuardGrantBroker({
          socketPath,
          signingStateDir: dir,
          bundlePersistence: persistence,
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
        yield* Effect.promise(() => broker.start("linux"));
        cleanups.push(() => broker.close());

        let failMerge = true;
        let merged = false;
        const forge: ShipForge = {
          repoVisibility: async () => "private",
          findOpenPullRequest: async () => null,
          createPullRequest: async () => ({ number: 147 }),
          isPullRequestMerged: async () => merged,
          mergePullRequest: async () => {
            if (failMerge) return { exitCode: 1, message: "transient merge failure" };
            merged = true;
            return { exitCode: 0, message: "merged" };
          },
        };

        const deps: ShipQueueDeps = {
          root: queueRoot,
          run: defaultDeps(queueRoot).run,
          forge,
          guard: makeGuardProtocolGuard({ socketPath }),
          secretScan: async () => [],
          hygieneScan: async () => ({ kind: "pass", log: "" }),
          commentHygieneScan: async () => ({ ok: true }),
          clock,
          isProcessAlive: () => true,
          self: SELF,
          watcherWaitMs: 60_000,
          onMerged: [makeGuardMergedHook({ socketPath })],
        };

        // 1. Submit job 1; worker parks on ACTION_REQUIRED and opens the owner's modal.
        const submit1 = yield* Effect.promise(() =>
          submitJob(deps, {
            worktree: wt,
            branch,
            title: "protected change",
            body: "Protected diff.\n\nCloses #147\n",
            identity: { thread: "thread-147" },
          }),
        );
        expect(submit1.ok).toBe(true);
        if (!submit1.ok) return;
        expect(
          yield* Effect.promise(() =>
            bindGuardJob({ jobId: submit1.id, worktree: wt, branch, socketPath }),
          ),
        ).toMatchObject({ ok: true });

        peer.threadId = "";
        peer.pid = 9200;
        const unwatch1 = registerWatcher(queueRoot, submit1.id, SELF);
        expect(yield* Effect.promise(() => runJob(deps, submit1.id))).toBe("blocked");
        const pendingList = broker.listPending();
        expect(pendingList, readLog(queueRoot, submit1.id)).toHaveLength(1);
        const requestId = pendingList[0]!.requestId;

        // Approve the PR bundle grant -> expires in 24h (not 7d).
        const resolved = broker.resolveRequest(requestId, {
          decision: "approve",
          scope: "bundle",
        });
        expect(resolved.found).toBe(true);
        expect(yield* Effect.promise(() => resolved.persisted!)).toBe(true);
        const activeAfterApprove = yield* Effect.promise(() => broker.listActiveGrants());
        expect(activeAfterApprove).toHaveLength(1);
        const grant = activeAfterApprove[0]!;
        expect(grant.kind).toBe("guard_bundle");
        expect(Date.parse(grant.expiresAt!) - Date.parse(grant.createdAt)).toBe(
          BUNDLE_GRANT_MAX_AGE_MS,
        );
        expect(BUNDLE_GRANT_MAX_AGE_MS).toBe(24 * 60 * 60 * 1000);

        // 2. Job 1 resumes, passes house gate, then fails at merge (unrelated failure).
        nowMs += 15_000;
        vi.setSystemTime(nowMs);
        expect(yield* Effect.promise(() => runJob(deps, submit1.id))).toBe("ended");
        unwatch1();
        expect(readJob(queueRoot, submit1.id)?.state).toBe("failed");

        // An unmerged job or an untrusted worker PID cannot revoke the grant via job_merged.
        expect(
          yield* Effect.promise(() => notifyGuardJobMerged({ jobId: submit1.id, socketPath })),
        ).toMatchObject({ ok: false, error: "job has not merged" });
        peer.pid = 9999;
        expect(
          yield* Effect.promise(() => notifyGuardJobMerged({ jobId: submit1.id, socketPath })),
        ).toMatchObject({ ok: false, error: "caller is not a trusted ship-queue worker" });
        expect(yield* Effect.promise(() => broker.listActiveGrants())).toHaveLength(1);

        // 3. Resubmit the exact same diff: reuses approval with ZERO new modal, merges, and revokes!
        failMerge = false;
        peer.threadId = "thread-147";
        peer.pid = 9100;
        const submit2 = yield* Effect.promise(() =>
          submitJob(deps, {
            worktree: wt,
            branch,
            title: "protected change",
            body: "Protected diff.\n\nCloses #147\n",
            identity: { thread: "thread-147" },
          }),
        );
        expect(submit2.ok).toBe(true);
        if (!submit2.ok) return;
        expect(
          yield* Effect.promise(() =>
            bindGuardJob({ jobId: submit2.id, worktree: wt, branch, socketPath }),
          ),
        ).toMatchObject({ ok: true });

        peer.threadId = "";
        peer.pid = 9200;
        const unwatch2 = registerWatcher(queueRoot, submit2.id, SELF);
        expect(yield* Effect.promise(() => runJob(deps, submit2.id))).toBe("ended");
        unwatch2();
        expect(readJob(queueRoot, submit2.id)?.state).toBe("done");
        expect(readLog(queueRoot, submit2.id)).toContain("protected diff approval reused:");
        expect(broker.listPending()).toHaveLength(0);

        // Immediately after merge, the grant is revoked and recorded in audit events.
        expect(yield* Effect.promise(() => broker.listActiveGrants())).toHaveLength(0);
        const events = yield* repo.listRecentEvents(50);
        expect(events.some((e) => e.eventType === "revoked" && e.reason === "pr-merged")).toBe(
          true,
        );
      }).pipe(Effect.provide(GuardGrants.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
  );

  it.effect(
    "supersedes prior active grants on the same repo and branch, and reconciles merged ship-queue jobs",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["Date"] });
        let nowMs = FIXED_NOW;
        vi.setSystemTime(nowMs);
        const clock = { now: () => new Date(nowMs).toISOString() };

        const repo = yield* GuardGrants.GuardGrantsRepository;
        const persistence = yield* GuardGrants.makeGuardBundlePersistenceEffect(repo);

        const dir = tempDir("guard-supersede-");
        const queueRoot = NodePath.join(dir, "queue");
        NodeFS.mkdirSync(queueRoot, { recursive: true });
        const socketPath = NodePath.join(dir, "guard.sock");
        const peer = { threadId: "thread-a", pid: 9400 };
        const pendingWaiters: Array<(id: string) => void> = [];

        const broker = new GuardGrantBroker({
          socketPath,
          signingStateDir: dir,
          bundlePersistence: persistence,
          resolvePeerThreadId: async () => ({
            verified: true,
            threadId: peer.threadId,
            peerPid: peer.pid,
          }),
        });
        broker.subscribe((ev) => {
          if (ev.type === "pending_added") {
            for (const w of pendingWaiters.splice(0)) w(ev.request.requestId);
          }
        });
        yield* Effect.promise(() => broker.start("linux"));
        cleanups.push(() => broker.close());

        const approveBranch = async (threadId: string, branch: string, diffHex: string) => {
          peer.threadId = threadId;
          const pending = new Promise<string>((resolve) => pendingWaiters.push(resolve));
          const req = requestGuardGrant({
            guard: "ship-queue",
            command: ["ship-queue", "submit", dir, branch],
            cwd: dir,
            refusal: "protected diff",
            socketPath,
            bundle: {
              repo: "example-org/example-repo",
              branch,
              pr_or_issue: "",
              gates: [{ gate_id: "allowlist", reason: "exceptions.json" }],
              protected_paths: ["host-guards/exceptions.json"],
              protected_diff_sha256: diffHex.repeat(64),
              body_sha256: "",
              commit_sha: diffHex.repeat(40),
              summary: `grant ${branch} ${diffHex}`,
            },
          });
          const reqId = await pending;
          const res = broker.resolveRequest(reqId, { decision: "approve", scope: "bundle" });
          expect(await res.persisted).toBe(true);
          return await req;
        };

        // 1. Two approvals for the same (repo, branch) keep only the latest active (no duplicates).
        const first = yield* Effect.promise(() => approveBranch("thread-a", "feat/dup", "a"));
        const second = yield* Effect.promise(() => approveBranch("thread-b", "feat/dup", "b"));
        expect(first.ok).toBe(true);
        expect(second.ok).toBe(true);
        const afterDup = yield* Effect.promise(() => broker.listActiveGrants());
        expect(afterDup).toHaveLength(1);
        expect(afterDup[0]!.grantId).toBe(second.grantId);

        // 2. Startup reconciliation revokes grants merged at or after createdAt,
        //    and ignores older historical merges before a newer grant on a reused branch.
        const mergedJob = createJob(
          queueRoot,
          {
            repo: "example-org/example-repo",
            primary: dir,
            worktree: dir,
            branch: "feat/dup",
            base_branch: "main",
            remote: "origin",
            title: "merged later",
            head_sha: "b".repeat(40),
            action_digest: protectedDiffDigest({
              repo: "example-org/example-repo",
              branch: "feat/dup",
              pr_or_issue: "",
              gates: [{ gate_id: "allowlist", reason: "exceptions.json" }],
              protected_paths: ["host-guards/exceptions.json"],
              protected_diff_sha256: "b".repeat(64),
              body_sha256: "",
              commit_sha: "b".repeat(40),
              summary: "grant feat/dup b",
            }),
          },
          "Closes #147\n",
          clock,
        );
        nowMs += 10_000;
        vi.setSystemTime(nowMs);
        updateJob(queueRoot, mergedJob.id, { merge_exit: 0, pr: 200 });
        endJob(
          queueRoot,
          mergedJob.id,
          { state: "done", line: `DONE job=${mergedJob.id} pr=200` },
          clock,
        );

        // Historical merged job BEFORE a newer grant on a reused branch name.
        const oldJob = createJob(
          queueRoot,
          {
            repo: "example-org/example-repo",
            primary: dir,
            worktree: dir,
            branch: "feat/reused",
            base_branch: "main",
            remote: "origin",
            title: "old merged job",
            head_sha: "c".repeat(40),
          },
          "Closes #100\n",
          clock,
        );
        updateJob(queueRoot, oldJob.id, { merge_exit: 0, pr: 100 });
        endJob(
          queueRoot,
          oldJob.id,
          { state: "done", line: `DONE job=${oldJob.id} pr=100` },
          clock,
        );

        // Historical failed-after-merge job (`remote_branch_left`: state="failed", merge_exit=0, ended_at set)
        // must NOT be treated as live +Infinity forever and must NOT revoke a newer grant on a reused branch.
        const remoteLeftJob = createJob(
          queueRoot,
          {
            repo: "example-org/example-repo",
            primary: dir,
            worktree: dir,
            branch: "feat/remote-left",
            base_branch: "main",
            remote: "origin",
            title: "old merged then remote_branch_left",
            head_sha: "e".repeat(40),
          },
          "Closes #101\n",
          clock,
        );
        updateJob(queueRoot, remoteLeftJob.id, { merge_exit: 0, pr: 101 });
        failJob(queueRoot, remoteLeftJob.id, "remote_branch_left pr=101 (merged)", clock);

        nowMs += 50_000;
        vi.setSystemTime(nowMs);
        const reusedGrant = yield* Effect.promise(() =>
          approveBranch("thread-c", "feat/reused", "d"),
        );
        const remoteLeftNewGrant = yield* Effect.promise(() =>
          approveBranch("thread-d", "feat/remote-left", "f"),
        );
        expect(reusedGrant.ok).toBe(true);
        expect(remoteLeftNewGrant.ok).toBe(true);

        const reconciled = yield* Effect.promise(() =>
          reconcileMergedShipQueueGrants(broker, queueRoot),
        );
        expect(reconciled).toBe(1);
        const remaining = yield* Effect.promise(() => broker.listActiveGrants());
        expect(remaining.map((g) => g.grantId).toSorted()).toEqual(
          [reusedGrant.grantId!, remoteLeftNewGrant.grantId!].toSorted(),
        );
        const events = yield* repo.listRecentEvents(50);
        expect(events.some((e) => e.eventType === "revoked" && e.reason === "superseded")).toBe(
          true,
        );
      }).pipe(Effect.provide(GuardGrants.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
  );

  it("supersedes prior active grants on the same repo and branch in memory-only mode", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(FIXED_NOW);
    const dir = tempDir("guard-mem-supersede-");
    const socketPath = NodePath.join(dir, "guard.sock");
    const peer = { threadId: "thread-m1", pid: 9500 };
    const pendingWaiters: Array<(id: string) => void> = [];
    const broker = new GuardGrantBroker({
      socketPath,
      signingStateDir: dir,
      resolvePeerThreadId: async () => ({
        verified: true,
        threadId: peer.threadId,
        peerPid: peer.pid,
      }),
    });
    broker.subscribe((ev) => {
      if (ev.type === "pending_added") {
        for (const w of pendingWaiters.splice(0)) w(ev.request.requestId);
      }
    });
    await broker.start("linux");
    cleanups.push(() => broker.close());

    const approveMem = async (threadId: string, diffHex: string) => {
      peer.threadId = threadId;
      const pending = new Promise<string>((resolve) => pendingWaiters.push(resolve));
      const req = requestGuardGrant({
        guard: "ship-queue",
        command: ["ship-queue", "submit", dir, "feat/mem-dup"],
        cwd: dir,
        refusal: "protected diff",
        socketPath,
        bundle: {
          repo: "example-org/example-repo",
          branch: "feat/mem-dup",
          pr_or_issue: "",
          gates: [{ gate_id: "allowlist", reason: "exceptions.json" }],
          protected_paths: ["host-guards/exceptions.json"],
          protected_diff_sha256: diffHex.repeat(64),
          body_sha256: "",
          commit_sha: diffHex.repeat(40),
          summary: `mem grant ${diffHex}`,
        },
      });
      const reqId = await pending;
      const res = broker.resolveRequest(reqId, { decision: "approve", scope: "bundle" });
      expect(await res.persisted).toBe(true);
      return await req;
    };

    const g1 = await approveMem("thread-m1", "1");
    const g2 = await approveMem("thread-m2", "2");
    expect(g1.ok).toBe(true);
    expect(g2.ok).toBe(true);
    const active = await broker.listActiveGrants();
    expect(active).toHaveLength(1);
    expect(active[0]!.grantId).toBe(g2.grantId);
  });
});
