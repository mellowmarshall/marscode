// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Real git-backed tests for generic deploy targets, prod-ahead-of-test guard, coalescing, and clean detached worktree execution.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  createSignedDeployApprovalEnvelope,
  verifyDeployApproval,
} from "@t3tools/guard-protocol/deploy-approval";
import { generateGuardSigningKeyPair } from "@t3tools/guard-protocol/signing";
import { defaultDeps } from "./cli.ts";

import type { SubcommandIo } from "./cliSubcommands.ts";
import { parseShipDeclaration } from "./declaration.ts";
import { declarationKeyProblems } from "./declarationKeys.ts";
import { prepareCleanDeployWorktree } from "./deployCheckout.ts";
import { runDeploySubcommand } from "./deployCli.ts";
import {
  dismissRepoDeployPrompt,
  evaluateProdGuard,
  listRepoDeployStates,
  readRepoDeployState,
  reconcileActiveDeployRun,
  recordPostMergeDeployState,
  repoDeployApprovalsDir,
  repoDeployLockPath,
  repoDeployWorktreePath,
  writeRepoDeployState,
} from "./deployState.ts";
import { createJob, mark, readJob, readLog, updateJob } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { runPostMergeSync } from "./postMergeSync.ts";
import { claimLock, releaseLock } from "./processLocks.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return res.trim();
}

interface TestRepoFixture {
  readonly root: string;
  readonly bare: string;
  readonly primary: string;
  readonly markerDir: string;
  readonly deps: ShipQueueDeps;
  readonly io: SubcommandIo & {
    readonly stdoutText: () => string;
    readonly stderrText: () => string;
  };
  commitFile: (relPath: string, content: string, message: string, executable?: boolean) => string;
}

function createFixture(confLines: ReadonlyArray<string>, scriptBody: string): TestRepoFixture {
  const base = makeTempDir("sq-deploy-test-");
  const root = NodePath.join(base, "queue");
  const bare = NodePath.join(base, "origin.git");
  const primary = NodePath.join(base, "repo");
  const markerDir = NodePath.join(base, "markers");
  NodeFS.mkdirSync(root, { recursive: true });
  NodeFS.mkdirSync(markerDir, { recursive: true });

  runGit(base, ["init", "--bare", "--initial-branch=main", bare]);
  runGit(base, ["clone", bare, primary]);
  runGit(primary, ["config", "user.email", "test@example.com"]);
  runGit(primary, ["config", "user.name", "Test Runner"]);

  const commitFile = (relPath: string, content: string, message: string, executable = false) => {
    const abs = NodePath.join(primary, relPath);
    NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
    NodeFS.writeFileSync(abs, content, "utf8");
    if (executable) NodeFS.chmodSync(abs, 0o755);
    runGit(primary, ["add", relPath]);
    runGit(primary, ["commit", "-m", message]);
    runGit(primary, ["push", "-u", "origin", "main"]);
    return runGit(primary, ["rev-parse", "HEAD"]);
  };

  commitFile(
    ".tree-guard.conf",
    ["base_ref=origin/main", "ship_repo=demo", "ship_gh_repo=acme/demo", ...confLines].join("\n") +
      "\n",
    "add ship declaration",
  );
  commitFile("scripts/ship/ship-steps.sh", scriptBody, "add ship steps", true);

  let out = "";
  let err = "";
  const io: TestRepoFixture["io"] = {
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    env: { ...process.env, DEPLOY_MARKER_DIR: markerDir },
    cwd: primary,
    stdoutText: () => out,
    stderrText: () => err,
  };

  let tick = Date.parse("2026-11-30T12:00:00.000Z");
  const deps: ShipQueueDeps = {
    ...defaultDeps(root),
    root,
    run: nodeProcessRunner,
    clock: {
      now: () => {
        tick += 1_000;
        return new Date(tick).toISOString();
      },
    },
    isProcessAlive: (id) => id.pid === process.pid,
    self: { pid: process.pid, startTicks: "1" },
    requestDeployApproval: undefined,
  };

  return { root, bare, primary, markerDir, deps, io, commitFile };
}

function makeJob(
  fixture: TestRepoFixture,
  id: string,
  threadId: string,
  headSha: string,
): JobRecord {
  return createJob(
    fixture.root,
    {
      repo: "acme/demo",
      primary: fixture.primary,
      worktree: fixture.primary,
      branch: `feat/job-${id}`,
      base_branch: "main",
      remote: "origin",
      title: `Feature ${id}`,
      head_sha: headSha,
      thread_id: threadId,
    },
    `Closes #${id}\n`,
    fixture.deps.clock,
  ).record;
}

describe("ship-queue generic deploy targets and prod-ahead-of-test guard", () => {
  it("recognizes ship_deploy_test and ship_deploy_prod without declaration warnings", () => {
    const conf = [
      "ship_repo=demo",
      "ship_deploy_test=scripts/ship/ship-steps.sh deploy-test",
      "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
    ].join("\n");
    expect(declarationKeyProblems(conf)).toEqual([]);
    const decl = parseShipDeclaration(conf);
    expect(decl.deployTest).toBe("scripts/ship/ship-steps.sh deploy-test");
    expect(decl.deployProd).toBe("scripts/ship/ship-steps.sh deploy-prod");
  });

  it("creates no deploy prompt when a repo declares no ship_deploy* keys", async () => {
    const fixture = createFixture([], "#!/usr/bin/env bash\nexit 0\n");
    const sha = runGit(fixture.primary, ["rev-parse", "HEAD"]);
    const job = makeJob(fixture, "101", "thread-no-deploy", sha);

    await runPostMergeSync(fixture.deps, job, 10);
    expect(listRepoDeployStates(fixture.root)).toEqual([]);

    const exit = await runDeploySubcommand(
      fixture.root,
      [fixture.primary],
      fixture.io,
      fixture.deps,
    );
    expect(exit).toBe(1);
    expect(fixture.io.stderrText()).toContain("declares no ship_deploy");
  });

  it("enforces prod-ahead-of-test for test+prod repos, unlocks solo prod after test, and stops both if test fails", async () => {
    const fixture = createFixture(
      [
        "ship_deploy_test=scripts/ship/ship-steps.sh deploy-test",
        "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
      ],
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'case "${1:-}" in',
        "  deploy-test)",
        '    [ ! -f "${DEPLOY_MARKER_DIR}/fail-test" ] || exit 19',
        '    printf "%s|%s|%s\\n" "$SHIP_QUEUE_DEPLOY_ENV" "$SHIP_QUEUE_DEPLOY_SHA" "$(pwd)" >> "${DEPLOY_MARKER_DIR}/runs.log"',
        "    ;;",
        "  deploy-prod)",
        '    printf "%s|%s|%s\\n" "$SHIP_QUEUE_DEPLOY_ENV" "$SHIP_QUEUE_DEPLOY_SHA" "$(pwd)" >> "${DEPLOY_MARKER_DIR}/runs.log"',
        "    ;;",
        "  *) exit 2 ;;",
        "esac",
        "",
      ].join("\n"),
    );

    // Dirty the primary checkout on a feature branch to verify deploys always use the clean detached worktree.
    runGit(fixture.primary, ["checkout", "-b", "dirty-local"]);
    NodeFS.writeFileSync(NodePath.join(fixture.primary, "UNTRACKED.txt"), "local wip", "utf8");

    const sha1 = runGit(fixture.primary, ["rev-parse", "origin/main"]);
    const job1 = makeJob(fixture, "201", "thread-a", sha1);
    await runPostMergeSync(fixture.deps, job1, 41);

    const afterMerge = readRepoDeployState(fixture.root, "acme/demo");
    expect(afterMerge?.prompt?.sha).toBe(sha1);
    expect(afterMerge?.prompt?.prs).toEqual([41]);
    expect(afterMerge?.prompt?.targets).toEqual({
      default: false,
      test: true,
      prod: true,
      postMergeTest: false,
    });

    // Solo prod before test must fail closed.
    const blockedProd = await runDeploySubcommand(
      fixture.root,
      [fixture.primary, "--env", "prod"],
      fixture.io,
      fixture.deps,
    );
    expect(blockedProd).toBe(1);
    expect(fixture.io.stderrText()).toContain("Nothing has been deployed to Test yet");

    // Deploy test succeeds from the clean detached worktree and keeps prompt active so solo prod unlocks.
    const testExit = await runDeploySubcommand(
      fixture.root,
      [fixture.primary, "--env", "test"],
      fixture.io,
      fixture.deps,
    );
    expect(testExit).toBe(0);
    const afterTest = readRepoDeployState(fixture.root, "acme/demo");
    expect(afterTest?.testSha).toBe(sha1);
    expect(afterTest?.prodSha).toBeUndefined();
    expect(afterTest?.prompt?.sha).toBe(sha1);

    // Solo prod is now allowed because testSha matches sha1.
    const prodExit = await runDeploySubcommand(
      fixture.root,
      [fixture.primary, "--env", "prod"],
      fixture.io,
      fixture.deps,
    );
    expect(prodExit).toBe(0);
    const afterProd = readRepoDeployState(fixture.root, "acme/demo");
    expect(afterProd?.prodSha).toBe(sha1);
    expect(afterProd?.prompt).toBeNull();

    // Advance origin/main with a second commit.
    runGit(fixture.primary, ["checkout", "-f", "main"]);
    NodeFS.rmSync(NodePath.join(fixture.primary, "UNTRACKED.txt"), { force: true });
    const sha2 = fixture.commitFile("app.txt", "v2\n", "release v2");

    // Prod is now behind sha2 and test is still at sha1 -> solo prod must be refused.
    const guardVerdict = await evaluateProdGuard({
      primary: fixture.primary,
      targetSha: sha2,
      targets: { default: false, test: true, prod: true, postMergeTest: false },
      testSha: sha1,
      run: fixture.deps.run,
    });
    expect(guardVerdict.allowed).toBe(false);
    expect(guardVerdict.reason).toContain("has not been deployed to Test yet");

    // `--env both` stops if test fails and never runs prod.
    NodeFS.writeFileSync(NodePath.join(fixture.markerDir, "fail-test"), "1", "utf8");
    const bothFail = await runDeploySubcommand(
      fixture.root,
      [fixture.primary, "--env", "both"],
      fixture.io,
      fixture.deps,
    );
    expect(bothFail).toBe(19);
    const afterBothFail = readRepoDeployState(fixture.root, "acme/demo");
    expect(afterBothFail?.testSha).toBe(sha1);
    expect(afterBothFail?.prodSha).toBe(sha1);
    expect(afterBothFail?.lastRun?.error).toContain("prod skipped");

    // Once test succeeds, `--env both` deploys test then prod sequentially.
    NodeFS.rmSync(NodePath.join(fixture.markerDir, "fail-test"), { force: true });
    const bothOk = await runDeploySubcommand(
      fixture.root,
      [fixture.primary, "--env", "both"],
      fixture.io,
      fixture.deps,
    );
    expect(bothOk).toBe(0);
    const afterBothOk = readRepoDeployState(fixture.root, "acme/demo");
    expect(afterBothOk?.testSha).toBe(sha2);
    expect(afterBothOk?.prodSha).toBe(sha2);

    const runLines = NodeFS.readFileSync(NodePath.join(fixture.markerDir, "runs.log"), "utf8")
      .trim()
      .split("\n");
    const expectedTree = repoDeployWorktreePath(fixture.root, "acme/demo");
    expect(runLines).toEqual([
      `test|${sha1}|${expectedTree}`,
      `prod|${sha1}|${expectedTree}`,
      `test|${sha2}|${expectedTree}`,
      `prod|${sha2}|${expectedTree}`,
    ]);
  });

  it("tracks auto-test via ship_post_merge, coalesces merge bursts, refuses stale SHAs, and respects deploy.lock", async () => {
    const fixture = createFixture(
      [
        "ship_post_merge=scripts/ship/ship-steps.sh sync",
        "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
      ],
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'case "${1:-}" in',
        '  sync) [ ! -f "${SHIP_QUEUE_STATE}/fail-sync" ] || exit 1 ;;',
        '  deploy-prod) printf "prod:%s\\n" "$SHIP_QUEUE_DEPLOY_SHA" >> "${SHIP_QUEUE_STATE}/prod.log" ;;',
        "  *) exit 2 ;;",
        "esac",
        "",
      ].join("\n"),
    );

    const sha1 = runGit(fixture.primary, ["rev-parse", "HEAD"]);
    const job1 = makeJob(fixture, "301", "thread-1", sha1);
    await runPostMergeSync(fixture.deps, job1, 51);

    const state1 = readRepoDeployState(fixture.root, "acme/demo");
    expect(state1?.testSha).toBe(sha1);
    expect(state1?.prompt?.postMergeSync).toEqual({ ran: true, exitCode: 0, sha: sha1 });

    // Second merge with failing sync coalesces into the same prompt and does NOT advance testSha.
    NodeFS.writeFileSync(
      NodePath.join(fixture.root, "repos", "acme", "demo", "fail-sync"),
      "1",
      "utf8",
    );
    const sha2 = fixture.commitFile("next.txt", "v2\n", "second merge");
    const job2 = makeJob(fixture, "302", "thread-2", sha2);
    await runPostMergeSync(fixture.deps, job2, 52);

    const state2 = readRepoDeployState(fixture.root, "acme/demo");
    expect(state2?.testSha).toBe(sha1);
    expect(state2?.prompt?.sha).toBe(sha2);
    expect(state2?.prompt?.prs).toEqual([51, 52]);
    expect(state2?.prompt?.threadIds).toEqual(["thread-1", "thread-2"]);
    expect(state2?.prompt?.postMergeSync?.exitCode).toBe(1);

    // Stale SHA is rejected.
    const staleExit = await runDeploySubcommand(
      fixture.root,
      [fixture.primary, "--env", "prod", "--sha", sha1],
      fixture.io,
      fixture.deps,
    );
    expect(staleExit).toBe(1);
    expect(fixture.io.stderrText()).toContain("moved from");

    // Solo prod on sha2 is rejected while testSha is still sha1.
    const blockedExit = await runDeploySubcommand(
      fixture.root,
      [fixture.primary, "--env", "prod", "--sha", sha2],
      fixture.io,
      fixture.deps,
    );
    expect(blockedExit).toBe(1);
    expect(fixture.io.stderrText()).toContain("has not been deployed to Test yet");

    // H1 recovery: retrying --env test runs ship_post_merge to advance testSha and unblock solo prod.
    NodeFS.rmSync(NodePath.join(fixture.root, "repos", "acme", "demo", "fail-sync"), {
      force: true,
    });
    const retryTestExit = await runDeploySubcommand(
      fixture.root,
      [fixture.primary, "--env", "test", "--sha", sha2],
      fixture.io,
      fixture.deps,
    );
    expect(retryTestExit).toBe(0);
    expect(readRepoDeployState(fixture.root, "acme/demo")?.testSha).toBe(sha2);

    // M2 race guard: stale in-memory activeRun snapshot never overwrites already-finalized disk state.
    const freshDisk = readRepoDeployState(fixture.root, "acme/demo")!;
    const staleInMemory = {
      ...freshDisk,
      testSha: sha1,
      activeRun: {
        runId: "dep-finished-already",
        env: "test" as const,
        sha: sha2,
        status: "running" as const,
        startedAt: "2026-11-29T00:00:00.000Z",
        logPath: "/tmp/x.log",
        holder: { pid: 999_999, startTicks: "1" },
      },
    };
    const reconciled = reconcileActiveDeployRun(
      fixture.root,
      staleInMemory,
      () => false,
      "2026-11-29T00:10:00.000Z",
    );
    expect(reconciled.testSha).toBe(sha2);
    expect(reconciled.activeRun ?? null).toBeNull();
    expect(readRepoDeployState(fixture.root, "acme/demo")?.testSha).toBe(sha2);

    // Dedicated deploy.lock blocks concurrent deploys with exit 75.
    const lockFile = repoDeployLockPath(fixture.root, "acme/demo");
    expect(claimLock(lockFile, { pid: process.pid, startTicks: "999" }, () => true)).toBe(true);
    try {
      const busyExit = await runDeploySubcommand(
        fixture.root,
        [fixture.primary, "--env", "prod"],
        fixture.io,
        fixture.deps,
      );
      expect(busyExit).toBe(75);
    } finally {
      releaseLock(lockFile, { pid: process.pid, startTicks: "999" });
    }

    // Dismissing clears the prompt cleanly.
    const dismissed = dismissRepoDeployPrompt({
      root: fixture.root,
      repo: "acme/demo",
      promptId: state2?.prompt?.id,
      now: "2026-11-29T01:00:00.000Z",
    });
    expect(dismissed.ok).toBe(true);
    expect(readRepoDeployState(fixture.root, "acme/demo")?.prompt).toBeNull();

    // Idempotent job recording does not resurrect the dismissed prompt for the same jobId.
    const decl = parseShipDeclaration(
      NodeFS.readFileSync(NodePath.join(fixture.primary, ".tree-guard.conf"), "utf8"),
    );
    recordPostMergeDeployState({
      root: fixture.root,
      repo: "acme/demo",
      primary: fixture.primary,
      baseRef: "origin/main",
      baseSha: sha2,
      decl,
      jobId: job2.id,
      pr: 52,
      threadId: "thread-2",
      postMergeRan: false,
      now: "2026-11-29T01:01:00.000Z",
    });
    expect(readRepoDeployState(fixture.root, "acme/demo")?.prompt).toBeNull();
  });

  it("does not let ship_post_merge satisfy Test when ship_deploy_test is explicitly declared", async () => {
    const fixture = createFixture(
      [
        "ship_post_merge=scripts/ship/ship-steps.sh sync",
        "ship_deploy_test=scripts/ship/ship-steps.sh deploy-test",
        "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
      ],
      "#!/usr/bin/env bash\nexit 0\n",
    );
    const sha = runGit(fixture.primary, ["rev-parse", "HEAD"]);
    const job = makeJob(fixture, "401", "thread-401", sha);
    await runPostMergeSync(fixture.deps, job, 61);

    const state = readRepoDeployState(fixture.root, "acme/demo");
    expect(state?.prompt?.targets.postMergeTest).toBe(false);
    expect(state?.testSha).toBeUndefined();

    const blockedProd = await runDeploySubcommand(
      fixture.root,
      [fixture.primary, "--env", "prod"],
      fixture.io,
      fixture.deps,
    );
    expect(blockedProd).toBe(1);
    expect(fixture.io.stderrText()).toContain("Nothing has been deployed to Test yet");
  });

  it("passes approval file, SHIP_QUEUE_ROOT, and SHIP_QUEUE_BASE_SHA to deploy steps, strips HOST_GUARDS_TEST, and sweeps stale approval files", async () => {
    const fixture = createFixture(
      ["ship_deploy_test=scripts/ship/ship-steps.sh deploy-test"],
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'printf "%s|%s|%s|%s\\n" "$SHIP_QUEUE_ROOT" "$SHIP_QUEUE_BASE_SHA" "$SHIP_QUEUE_DEPLOY_APPROVAL_FILE" "${HOST_GUARDS_TEST:-}" >> "${SHIP_QUEUE_STATE}/env.log"',
        'if [ -n "$SHIP_QUEUE_DEPLOY_APPROVAL_FILE" ]; then [ -f "$SHIP_QUEUE_DEPLOY_APPROVAL_FILE" ]; fi',
        "",
      ].join("\n"),
    );
    const sha = runGit(fixture.primary, ["rev-parse", "HEAD"]);
    const keys = generateGuardSigningKeyPair();
    const pubkeyPath = NodePath.join(fixture.root, "guard.pub");
    NodeFS.writeFileSync(pubkeyPath, keys.publicKeyPem, { mode: 0o600 });
    const signed = createSignedDeployApprovalEnvelope({
      repo: "acme/demo",
      env: "test",
      commitSha: sha,
      approvedVia: "test-owner",
      privateKeyPem: keys.privateKeyPem,
      nowMs: Date.parse(fixture.deps.clock.now()),
    });
    if (!signed.ok) throw new Error(signed.error);
    const approvalsDir = repoDeployApprovalsDir(fixture.root, "acme/demo");
    NodeFS.mkdirSync(approvalsDir, { recursive: true, mode: 0o700 });
    const managedApproval = NodePath.join(approvalsDir, "dep-managed.json");
    NodeFS.writeFileSync(managedApproval, `${JSON.stringify(signed.envelope)}\n`, { mode: 0o600 });
    const staleApproval = NodePath.join(approvalsDir, "dep-stale.json");
    NodeFS.writeFileSync(staleApproval, '{"stale":true}\n', { mode: 0o600 });
    const oldTime = new Date("2020-01-01T00:00:00.000Z");
    NodeFS.utimesSync(staleApproval, oldTime, oldTime);

    const verifiedDeps: ShipQueueDeps = { ...fixture.deps, deployApprovalPubkeyPath: pubkeyPath };

    // A forged/unsigned approval file is refused before running the deploy step.
    const forgedApproval = NodePath.join(approvalsDir, "dep-forged.json");
    NodeFS.writeFileSync(forgedApproval, '{"forged":true}\n', { mode: 0o600 });
    const forgedExit = await runDeploySubcommand(
      fixture.root,
      [fixture.primary, "--env", "test", "--approval-file", forgedApproval],
      fixture.io,
      verifiedDeps,
    );
    expect(forgedExit).toBe(1);
    expect(fixture.io.stderrText()).toContain("invalid deploy approval");

    const exit1 = await runDeploySubcommand(
      fixture.root,
      [fixture.primary, "--env", "test", "--approval-file", managedApproval],
      {
        ...fixture.io,
        env: { ...fixture.io.env, HOST_GUARDS_TEST: "1" },
      },
      verifiedDeps,
    );
    expect(exit1).toBe(0);
    // Managed approval file and expired leftover files inside deploy-approvals/ are cleaned up.
    expect(NodeFS.existsSync(managedApproval)).toBe(false);
    expect(NodeFS.existsSync(staleApproval)).toBe(false);

    // Without --approval-file, ambient SHIP_QUEUE_DEPLOY_APPROVAL_FILE is cleared.
    const exit2 = await runDeploySubcommand(
      fixture.root,
      [fixture.primary, "--env", "test"],
      {
        ...fixture.io,
        env: {
          ...fixture.io.env,
          HOST_GUARDS_TEST: "1",
          SHIP_QUEUE_DEPLOY_APPROVAL_FILE: "/tmp/ambient-stale.json",
        },
      },
      fixture.deps,
    );
    expect(exit2).toBe(0);

    const lines = NodeFS.readFileSync(
      NodePath.join(fixture.root, "repos", "acme", "demo", "env.log"),
      "utf8",
    )
      .trim()
      .split("\n");
    expect(lines).toEqual([
      `${fixture.root}|${sha}|${managedApproval}|`,
      `${fixture.root}|${sha}||`,
    ]);
  });

  it("requests interactive deploy approval during post-merge, waits for deploy, passes signed envelope, and streams markers", async () => {
    const fixture = createFixture(
      [
        "ship_deploy_test=scripts/ship/ship-steps.sh deploy-test",
        "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
      ],
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'case "${1:-}" in',
        "  deploy-test|deploy-prod)",
        '    cp "$SHIP_QUEUE_DEPLOY_APPROVAL_FILE" "${SHIP_QUEUE_STATE}/captured-${SHIP_QUEUE_DEPLOY_ENV}.json"',
        '    printf "deployed %s %s\\n" "$SHIP_QUEUE_DEPLOY_ENV" "$SHIP_QUEUE_DEPLOY_SHA"',
        "    ;;",
        "  *) exit 2 ;;",
        "esac",
        "",
      ].join("\n"),
    );
    const sha = runGit(fixture.primary, ["rev-parse", "HEAD"]);
    const keys = generateGuardSigningKeyPair();
    const pubkeyPath = NodePath.join(fixture.root, "guard-501.pub");
    NodeFS.writeFileSync(pubkeyPath, keys.publicKeyPem, { mode: 0o600 });
    const job = makeJob(fixture, "501", "thread-modal", sha);
    let requestedRepo = "";
    let requestedProdAllowed = true;
    let requestedCommands:
      | { readonly test?: string | undefined; readonly prod?: string | undefined }
      | undefined;

    const deps: ShipQueueDeps = {
      ...fixture.deps,
      deployApprovalPubkeyPath: pubkeyPath,
      requestDeployApproval: async ({ deploy }) => {
        requestedRepo = deploy.repo;
        requestedProdAllowed = deploy.prodGuard.allowed;
        requestedCommands = deploy.commands;
        const signed = createSignedDeployApprovalEnvelope({
          repo: deploy.repo,
          env: "both",
          commitSha: deploy.sha,
          threadId: "thread-modal",
          approvedVia: "test:owner",
          privateKeyPem: keys.privateKeyPem,
          nowMs: Date.parse("2026-11-30T12:00:00.000Z"),
        });
        if (!signed.ok) throw new Error(signed.error);
        return {
          ok: true,
          env: "both",
          approval: signed.envelope,
          grantId: signed.envelope.payload.approvalId,
          threadId: "thread-modal",
        };
      },
    };

    await runPostMergeSync(deps, job, 71);

    expect(requestedRepo).toBe("acme/demo");
    expect(requestedProdAllowed).toBe(false);
    expect(requestedCommands).toEqual({
      test: "scripts/ship/ship-steps.sh deploy-test",
      prod: "scripts/ship/ship-steps.sh deploy-prod",
    });
    const log = readLog(fixture.root, job.id);
    expect(log).toContain(`DEPLOY_APPROVAL job=${job.id} repo=acme/demo sha=${sha.slice(0, 12)}`);
    expect(log).toContain(`DEPLOY_APPROVED job=${job.id} env=both sha=${sha.slice(0, 12)}`);
    expect(log).toContain(`DEPLOY_EXIT=0 env=both sha=${sha.slice(0, 12)}`);
    expect(log).toContain(`deployed test ${sha}`);
    expect(log).toContain(`deployed prod ${sha}`);

    const state = readRepoDeployState(fixture.root, "acme/demo");
    expect(state?.testSha).toBe(sha);
    expect(state?.prodSha).toBe(sha);
    expect(state?.prompt).toBeNull();

    // Verify captured Ed25519 approval envelope matches both phases and was cleaned up from deploy-approvals/.
    const capturedProd = NodePath.join(fixture.root, "repos", "acme", "demo", "captured-prod.json");
    const verified = verifyDeployApproval(
      JSON.parse(NodeFS.readFileSync(capturedProd, "utf8")),
      keys.publicKeyPem,
      {
        repo: "acme/demo",
        env: "prod",
        commitSha: sha,
        nowMs: Date.parse("2026-11-30T12:01:00.000Z"),
      },
    );
    expect(verified.ok).toBe(true);
    expect(NodeFS.readdirSync(repoDeployApprovalsDir(fixture.root, "acme/demo"))).toEqual([]);

    // Owner clicking Skip records DEPLOY_SKIPPED and executes zero deploys.
    const sha2 = fixture.commitFile("skip.txt", "skip\n", "skip commit");
    const job2 = makeJob(fixture, "502", "thread-modal", sha2);
    const skipDeps: ShipQueueDeps = {
      ...fixture.deps,
      requestDeployApproval: async () => ({
        ok: false,
        denied: true,
        skipped: true,
        error: "Skipped by owner in T3 Code",
      }),
    };
    await runPostMergeSync(skipDeps, job2, 72);
    const log2 = readLog(fixture.root, job2.id);
    expect(log2).toContain(
      `DEPLOY_APPROVAL job=${job2.id} repo=acme/demo sha=${sha2.slice(0, 12)}`,
    );
    expect(log2).toContain(`DEPLOY_SKIPPED job=${job2.id} reason=owner_skipped`);
    expect(log2).not.toContain("DEPLOY_EXIT=");
    const state2 = readRepoDeployState(fixture.root, "acme/demo");
    expect(state2?.testSha).toBe(sha);
    expect(state2?.prodSha).toBe(sha);
    expect(state2?.prompt).toBeNull();
  });

  it("recovers post-merge deploy after a crash following SYNC_EXIT without re-running ship_post_merge, and refuses duplicate deploys after DEPLOY_APPROVED", async () => {
    const fixture = createFixture(
      [
        "ship_post_merge=scripts/ship/ship-steps.sh sync",
        "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
      ],
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'case "${1:-}" in',
        '  sync) printf "sync\\n" >> "${SHIP_QUEUE_STATE}/sync-count.log" ;;',
        '  deploy-prod) printf "prod:%s\\n" "$SHIP_QUEUE_DEPLOY_SHA" >> "${SHIP_QUEUE_STATE}/prod-count.log" ;;',
        "  *) exit 2 ;;",
        "esac",
        "",
      ].join("\n"),
    );
    const sha = runGit(fixture.primary, ["rev-parse", "HEAD"]);
    const keys = generateGuardSigningKeyPair();
    const pubkeyPath = NodePath.join(fixture.root, "guard-601.pub");
    NodeFS.writeFileSync(pubkeyPath, keys.publicKeyPem, { mode: 0o600 });

    // 1. Crash after ship_post_merge succeeded (sync_exit=0) during DEPLOY_APPROVAL wait.
    const job1 = makeJob(fixture, "601", "thread-recover", sha);
    recordPostMergeDeployState({
      root: fixture.root,
      repo: "acme/demo",
      primary: fixture.primary,
      baseRef: "origin/main",
      baseSha: sha,
      decl: parseShipDeclaration(
        NodeFS.readFileSync(NodePath.join(fixture.primary, ".tree-guard.conf"), "utf8"),
      ),
      jobId: job1.id,
      pr: 81,
      threadId: "thread-recover",
      postMergeRan: true,
      postMergeExit: 0,
      now: fixture.deps.clock.now(),
    });
    updateJob(fixture.root, job1.id, { sync_exit: 0, waiting_for: "deploy" });
    mark(fixture.root, job1.id, "SYNC_EXIT=0");
    mark(
      fixture.root,
      job1.id,
      `DEPLOY_APPROVAL job=${job1.id} repo=acme/demo sha=${sha.slice(0, 12)}`,
    );

    let approvalCalls = 0;
    const recoverDeps: ShipQueueDeps = {
      ...fixture.deps,
      deployApprovalPubkeyPath: pubkeyPath,
      requestDeployApproval: async ({ deploy }) => {
        approvalCalls += 1;
        expect(deploy.postMergeSync).toEqual({ ran: true, exitCode: 0 });
        expect(deploy.prodGuard.allowed).toBe(true);
        const signed = createSignedDeployApprovalEnvelope({
          repo: deploy.repo,
          env: "prod",
          commitSha: deploy.sha,
          threadId: "thread-recover",
          approvedVia: "test:owner",
          privateKeyPem: keys.privateKeyPem,
          nowMs: Date.parse("2026-11-30T12:00:00.000Z"),
        });
        if (!signed.ok) throw new Error(signed.error);
        return { ok: true, env: "prod", approval: signed.envelope };
      },
    };

    await runPostMergeSync(recoverDeps, readJob(fixture.root, job1.id)!, 81);
    expect(approvalCalls).toBe(1);
    expect(
      NodeFS.existsSync(NodePath.join(fixture.root, "repos", "acme", "demo", "sync-count.log")),
    ).toBe(false);
    expect(readLog(fixture.root, job1.id)).toContain(
      `DEPLOY_EXIT=0 env=prod sha=${sha.slice(0, 12)}`,
    );
    expect(readJob(fixture.root, job1.id)?.waiting_for).toBeUndefined();

    // 2. Crash after DEPLOY_APPROVED before DEPLOY_EXIT= must NOT prompt or deploy a second time.
    const job2 = makeJob(fixture, "602", "thread-recover", sha);
    updateJob(fixture.root, job2.id, { sync_exit: 0, waiting_for: "deploy" });
    mark(fixture.root, job2.id, "SYNC_EXIT=0");
    mark(
      fixture.root,
      job2.id,
      `DEPLOY_APPROVED job=${job2.id} env=prod sha=${sha.slice(0, 12)} approval=dep_mid_crash`,
    );
    let duplicateCalls = 0;
    await runPostMergeSync(
      {
        ...fixture.deps,
        requestDeployApproval: async () => {
          duplicateCalls += 1;
          return { ok: false, skipped: true };
        },
      },
      readJob(fixture.root, job2.id)!,
      82,
    );
    expect(duplicateCalls).toBe(0);
    expect(readLog(fixture.root, job2.id)).toContain(
      `DEPLOY_EXIT=1 sha=${sha.slice(0, 12)} error=interrupted_during_deploy`,
    );
    expect(readJob(fixture.root, job2.id)?.waiting_for).toBeUndefined();
  });

  it("auto-runs test then prompts prod on two-target repos, recovers after DEPLOY_PHASE_EXIT, and refuses auto prod", async () => {
    const fixture = createFixture(
      [
        "ship_deploy_test=scripts/ship/ship-steps.sh deploy-test",
        "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
      ],
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'case "${1:-}" in',
        '  deploy-test) printf "test:%s\\n" "$SHIP_QUEUE_DEPLOY_SHA" >> "${SHIP_QUEUE_STATE}/phase.log" ;;',
        '  deploy-prod) printf "prod:%s\\n" "$SHIP_QUEUE_DEPLOY_SHA" >> "${SHIP_QUEUE_STATE}/phase.log" ;;',
        "  *) exit 2 ;;",
        "esac",
        "",
      ].join("\n"),
    );
    const sha = runGit(fixture.primary, ["rev-parse", "HEAD"]);
    const keys = generateGuardSigningKeyPair();
    const pubkeyPath = NodePath.join(fixture.root, "guard-701.pub");
    NodeFS.writeFileSync(pubkeyPath, keys.publicKeyPem, { mode: 0o600 });

    // 1. Auto-approved test phase runs silently, writes DEPLOY_PHASE_EXIT=0, then prompts prod with prodGuard.allowed=true.
    const job1 = makeJob(fixture, "701", "thread-auto", sha);
    const seenPhases: Array<{ testSha?: string | undefined; prodAllowed: boolean }> = [];
    let call = 0;
    const autoThenProdDeps: ShipQueueDeps = {
      ...fixture.deps,
      deployApprovalPubkeyPath: pubkeyPath,
      requestDeployApproval: async ({ deploy }) => {
        call += 1;
        seenPhases.push({ testSha: deploy.testSha, prodAllowed: deploy.prodGuard.allowed });
        const env = call === 1 ? "test" : "prod";
        const signed = createSignedDeployApprovalEnvelope({
          repo: deploy.repo,
          env,
          commitSha: deploy.sha,
          threadId: "thread-auto",
          approvedVia: call === 1 ? "t3-auto-deploy" : "test:owner",
          privateKeyPem: keys.privateKeyPem,
          nowMs: Date.parse("2026-11-30T12:00:00.000Z"),
        });
        if (!signed.ok) throw new Error(signed.error);
        return {
          ok: true,
          env,
          approval: signed.envelope,
          ...(call === 1 ? { auto: true } : {}),
        };
      },
    };

    await runPostMergeSync(autoThenProdDeps, job1, 91);
    expect(seenPhases).toEqual([
      { testSha: undefined, prodAllowed: false },
      { testSha: sha, prodAllowed: true },
    ]);
    const log1 = readLog(fixture.root, job1.id);
    expect(log1).toContain(`DEPLOY_APPROVED job=${job1.id} env=test sha=${sha.slice(0, 12)}`);
    expect(log1).toContain(" auto=true");
    expect(log1).toContain(`DEPLOY_PHASE_EXIT=0 env=test sha=${sha.slice(0, 12)}`);
    expect(log1).toContain(`DEPLOY_EXIT=0 env=prod sha=${sha.slice(0, 12)}`);
    const state1 = readRepoDeployState(fixture.root, "acme/demo");
    expect(state1?.testSha).toBe(sha);
    expect(state1?.prodSha).toBe(sha);

    // 2. Crash after DEPLOY_PHASE_EXIT=0 recovers cleanly into the prod prompt without re-running test.
    const sha2 = fixture.commitFile("phase2.txt", "phase2\n", "phase2 commit");
    const job2 = makeJob(fixture, "702", "thread-auto", sha2);
    writeRepoDeployState(fixture.root, "acme/demo", {
      version: 1,
      repo: "acme/demo",
      primary: fixture.primary,
      testSha: sha2,
      testDeployedAt: fixture.deps.clock.now(),
      lastRecordedJobId: job2.id,
    });
    mark(
      fixture.root,
      job2.id,
      `DEPLOY_APPROVED job=${job2.id} env=test sha=${sha2.slice(0, 12)} approval=t3d_auto auto=true`,
    );
    mark(
      fixture.root,
      job2.id,
      `DEPLOY_PHASE_EXIT=0 env=test sha=${sha2.slice(0, 12)} log=/tmp/test.log`,
    );
    let recoveryCalls = 0;
    await runPostMergeSync(
      {
        ...fixture.deps,
        requestDeployApproval: async ({ deploy }) => {
          recoveryCalls += 1;
          expect(deploy.testSha).toBe(sha2);
          expect(deploy.prodGuard.allowed).toBe(true);
          return { ok: false, denied: true, skipped: true, error: "Skipped by owner" };
        },
      },
      job2,
      92,
    );
    expect(recoveryCalls).toBe(1);
    expect(readLog(fixture.root, job2.id)).toContain(
      `DEPLOY_SKIPPED job=${job2.id} reason=owner_skipped`,
    );

    // 3. Defense-in-depth: refuse any broker reply claiming auto=true OR approvedVia=t3-auto-deploy for prod.
    const sha3 = fixture.commitFile("prod-block.txt", "prod\n", "prod block commit");
    const job3 = makeJob(fixture, "703", "thread-auto", sha3);
    const badAutoProd = createSignedDeployApprovalEnvelope({
      repo: "acme/demo",
      env: "prod",
      commitSha: sha3,
      threadId: "thread-auto",
      approvedVia: "t3-auto-deploy",
      privateKeyPem: keys.privateKeyPem,
      nowMs: Date.parse("2026-11-30T12:00:00.000Z"),
    });
    if (!badAutoProd.ok) throw new Error(badAutoProd.error);
    await runPostMergeSync(
      {
        ...fixture.deps,
        requestDeployApproval: async () => ({
          ok: true,
          env: "prod",
          approval: badAutoProd.envelope,
        }),
      },
      job3,
      93,
    );
    expect(readLog(fixture.root, job3.id)).toContain(
      `DEPLOY_EXIT=1 env=prod sha=${sha3.slice(0, 12)} error=auto_deploy_blocked_for_prod`,
    );

    // 4. Recovery after DEPLOY_PHASE_EXIT=0 refuses a duplicate auto=true test phase.
    const sha4 = fixture.commitFile("dup-phase.txt", "dup\n", "dup phase commit");
    const job4 = makeJob(fixture, "704", "thread-auto", sha4);
    mark(
      fixture.root,
      job4.id,
      `DEPLOY_APPROVED job=${job4.id} env=test sha=${sha4.slice(0, 12)} approval=t3d_p1 auto=true`,
    );
    mark(
      fixture.root,
      job4.id,
      `DEPLOY_PHASE_EXIT=0 env=test sha=${sha4.slice(0, 12)} log=/tmp/p1.log`,
    );
    const dupAutoTest = createSignedDeployApprovalEnvelope({
      repo: "acme/demo",
      env: "test",
      commitSha: sha4,
      threadId: "thread-auto",
      approvedVia: "t3-auto-deploy",
      privateKeyPem: keys.privateKeyPem,
      nowMs: Date.parse("2026-11-30T12:00:00.000Z"),
    });
    if (!dupAutoTest.ok) throw new Error(dupAutoTest.error);
    await runPostMergeSync(
      {
        ...fixture.deps,
        requestDeployApproval: async () => ({
          ok: true,
          env: "test",
          auto: true,
          approval: dupAutoTest.envelope,
        }),
      },
      job4,
      94,
    );
    expect(readLog(fixture.root, job4.id)).toContain(
      `DEPLOY_EXIT=1 env=test sha=${sha4.slice(0, 12)} error=duplicate_auto_deploy_phase`,
    );
    expect(readJob(fixture.root, job4.id)?.deploy_exit).toBe(1);
    expect(readJob(fixture.root, job1.id)?.deploy_exit).toBe(0);
  });

  describe("two post-merge deploys of one repo in one worker process", () => {
    const setup = () => {
      const fixture = createFixture(
        ["ship_deploy=scripts/ship/ship-steps.sh deploy"],
        [
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          'log="${SHIP_QUEUE_STATE}/lane.log"',
          'sha="$SHIP_QUEUE_DEPLOY_SHA"',
          'echo "start:$sha" >> "$log"',
          'echo built > "built-$sha.txt"',
          'if [ -f "${SHIP_QUEUE_STATE}/hold-$sha" ]; then',
          '  until [ -f "${SHIP_QUEUE_STATE}/go-$sha" ]; do sleep 0.05; done',
          "fi",
          '[ "$(git rev-parse HEAD)" = "$sha" ] && [ -f "built-$sha.txt" ] || { echo "torn:$sha" >> "$log"; exit 9; }',
          'echo "end:$sha" >> "$log"',
          "",
        ].join("\n"),
      );
      const stateDir = NodePath.join(fixture.root, "repos", "acme", "demo");
      NodeFS.mkdirSync(stateDir, { recursive: true });
      const laneLog = () => {
        const file = NodePath.join(stateDir, "lane.log");
        return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8").trim().split("\n") : [];
      };
      const keys = generateGuardSigningKeyPair();
      const pubkeyPath = NodePath.join(fixture.root, "guard-lane.pub");
      NodeFS.writeFileSync(pubkeyPath, keys.publicKeyPem, { mode: 0o600 });
      const asked: string[] = [];
      const deps: ShipQueueDeps = {
        ...fixture.deps,
        deployApprovalPubkeyPath: pubkeyPath,
        requestDeployApproval: async ({ deploy, jobId }) => {
          asked.push(jobId);
          const signed = createSignedDeployApprovalEnvelope({
            repo: deploy.repo,
            env: "default",
            commitSha: deploy.sha,
            threadId: "thread-lane",
            approvedVia: "test:owner",
            privateKeyPem: keys.privateKeyPem,
            nowMs: Date.parse("2026-11-30T12:00:00.000Z"),
          });
          if (!signed.ok) throw new Error(signed.error);
          return { ok: true, env: "default", approval: signed.envelope };
        },
      };
      const startHeldDeploy = async (id: string) => {
        const sha = runGit(fixture.primary, ["rev-parse", "HEAD"]);
        NodeFS.writeFileSync(NodePath.join(stateDir, `hold-${sha}`), "");
        const job = makeJob(fixture, id, "thread-lane", sha);
        const done = runPostMergeSync(deps, job, Number(id));
        await expect.poll(laneLog, { timeout: 20_000 }).toEqual([`start:${sha}`]);
        const release = () => NodeFS.writeFileSync(NodePath.join(stateDir, `go-${sha}`), "");
        return { sha, job, done, release };
      };
      return { fixture, deps, asked, laneLog, startHeldDeploy };
    };

    it("makes the second job wait, unasked, and hands off the landing lock meanwhile", async () => {
      const { fixture, deps, asked, laneLog, startHeldDeploy } = setup();
      const first = await startHeldDeploy("851");
      const sha2 = fixture.commitFile("second.txt", "2\n", "second");
      const job2 = makeJob(fixture, "852", "thread-lane", sha2);
      let handoffs = 0;
      const second = runPostMergeSync(deps, job2, 852, {
        onBeforeInteractiveDeploy: () => {
          handoffs += 1;
        },
      });
      await expect
        .poll(() => readJob(fixture.root, job2.id)?.waiting_for, { timeout: 20_000 })
        .toBe("deploy");
      expect(handoffs).toBe(1);
      expect(asked).toEqual([first.job.id]);
      expect(laneLog()).toEqual([`start:${first.sha}`]);

      const refused = await runDeploySubcommand(
        fixture.root,
        [fixture.primary],
        fixture.io,
        fixture.deps,
      );
      expect(refused).toBe(75);
      expect(NodeFS.existsSync(repoDeployLockPath(fixture.root, "acme/demo"))).toBe(true);

      first.release();
      await Promise.all([first.done, second]);
      expect(laneLog()).toEqual([
        `start:${first.sha}`,
        `end:${first.sha}`,
        `start:${sha2}`,
        `end:${sha2}`,
      ]);
      expect(asked).toEqual([first.job.id, job2.id]);
      expect(readJob(fixture.root, first.job.id)?.deploy_exit).toBe(0);
      expect(readJob(fixture.root, job2.id)?.deploy_exit).toBe(0);
      expect(readJob(fixture.root, job2.id)?.waiting_for).toBeUndefined();
      expect(NodeFS.existsSync(repoDeployLockPath(fixture.root, "acme/demo"))).toBe(false);
    });

    it("skips a waiting job when a newer head lands during its wait", async () => {
      const { fixture, deps, asked, laneLog, startHeldDeploy } = setup();
      const first = await startHeldDeploy("861");
      const sha2 = fixture.commitFile("second.txt", "2\n", "second");
      const job2 = makeJob(fixture, "862", "thread-lane", sha2);
      const second = runPostMergeSync(deps, job2, 862);
      await expect
        .poll(() => readJob(fixture.root, job2.id)?.waiting_for, { timeout: 20_000 })
        .toBe("deploy");
      fixture.commitFile("third.txt", "3\n", "third");
      first.release();
      await Promise.all([first.done, second]);
      expect(asked).toEqual([first.job.id]);
      expect(laneLog()).toEqual([`start:${first.sha}`, `end:${first.sha}`]);
      expect(readLog(fixture.root, job2.id)).toContain(
        `DEPLOY_SKIPPED job=${job2.id} reason=superseded`,
      );
      expect(readJob(fixture.root, job2.id)?.waiting_for).toBeUndefined();
    });
  });

  it("keeps the deploy grant of a running sibling when a stale prod prompt ends, and opens no prod prompt for an old head", async () => {
    const fixture = createFixture(
      [
        "ship_deploy_test=scripts/ship/ship-steps.sh deploy-test",
        "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
      ],
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'sha="$SHIP_QUEUE_DEPLOY_SHA"',
        'touch "${SHIP_QUEUE_STATE}/started-$sha"',
        'if [ -f "${SHIP_QUEUE_STATE}/hold-$sha" ]; then',
        '  until [ -f "${SHIP_QUEUE_STATE}/go-$sha" ]; do sleep 0.05; done',
        "fi",
        "",
      ].join("\n"),
    );
    const stateDir = NodePath.join(fixture.root, "repos", "acme", "demo");
    NodeFS.mkdirSync(stateDir, { recursive: true });
    const keys = generateGuardSigningKeyPair();
    const pubkeyPath = NodePath.join(fixture.root, "guard-grants.pub");
    NodeFS.writeFileSync(pubkeyPath, keys.publicKeyPem, { mode: 0o600 });
    const asked: string[] = [];
    const finished: string[] = [];
    let skipProd!: () => void;
    const prodSkipped = new Promise<void>((resolve) => {
      skipProd = resolve;
    });
    const deps: ShipQueueDeps = {
      ...fixture.deps,
      deployApprovalPubkeyPath: pubkeyPath,
      onDeployFinished: ({ jobId }) => {
        finished.push(jobId);
      },
      requestDeployApproval: async ({ deploy, jobId }) => {
        const env = deploy.testSha === deploy.sha ? "prod" : "test";
        asked.push(`${jobId}:${env}`);
        if (env === "prod") {
          await prodSkipped;
          return { ok: false, skipped: true };
        }
        const signed = createSignedDeployApprovalEnvelope({
          repo: deploy.repo,
          env,
          commitSha: deploy.sha,
          threadId: "thread-grants",
          approvedVia: "t3-auto-deploy",
          privateKeyPem: keys.privateKeyPem,
          nowMs: Date.parse("2026-11-30T12:00:00.000Z"),
        });
        if (!signed.ok) throw new Error(signed.error);
        return { ok: true, env, auto: true, approval: signed.envelope };
      },
    };

    const sha1 = runGit(fixture.primary, ["rev-parse", "HEAD"]);
    const job1 = makeJob(fixture, "871", "thread-grants", sha1);
    const first = runPostMergeSync(deps, job1, 871);
    await expect.poll(() => asked, { timeout: 20_000 }).toContain(`${job1.id}:prod`);
    finished.length = 0;

    const sha2 = fixture.commitFile("second.txt", "2\n", "second");
    NodeFS.writeFileSync(NodePath.join(stateDir, `hold-${sha2}`), "");
    const job2 = makeJob(fixture, "872", "thread-grants", sha2);
    const second = runPostMergeSync(deps, job2, 872);
    await expect
      .poll(() => NodeFS.existsSync(NodePath.join(stateDir, `started-${sha2}`)), {
        timeout: 20_000,
      })
      .toBe(true);

    skipProd();
    await first;
    expect(finished).toEqual([]);

    fixture.commitFile("third.txt", "3\n", "third");
    NodeFS.writeFileSync(NodePath.join(stateDir, `go-${sha2}`), "");
    await second;
    expect(finished).toEqual([job2.id]);
    expect(asked).toEqual([`${job1.id}:test`, `${job1.id}:prod`, `${job2.id}:test`]);
    expect(readLog(fixture.root, job2.id)).toContain(
      `DEPLOY_SKIPPED job=${job2.id} reason=superseded`,
    );
  });

  it("clears waiting_for before executeRepoDeploy runs and never sets waiting_for on immediate auto-deploy", async () => {
    const fixture = createFixture(
      ["ship_deploy=scripts/ship/ship-steps.sh deploy"],
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'node -e \'const fs=require("node:fs"); const root=process.env.SHIP_QUEUE_ROOT+"/jobs"; const entries=fs.readdirSync(root).filter((d)=>/^[0-9]+$/.test(d)).sort(); const id=entries.at(-1); const j=JSON.parse(fs.readFileSync(root+"/"+id+"/job.json","utf8")); fs.appendFileSync(process.env.SHIP_QUEUE_STATE+"/waiting-during-deploy.log", id+":"+String(j.waiting_for ?? "none")+"\\n");\'',
        'printf "deployed %s\\n" "$SHIP_QUEUE_DEPLOY_SHA" >> "${SHIP_QUEUE_STATE}/auto.log"',
        "",
      ].join("\n"),
    );
    const sha = runGit(fixture.primary, ["rev-parse", "HEAD"]);
    const keys = generateGuardSigningKeyPair();
    const pubkeyPath = NodePath.join(fixture.root, "guard-801.pub");
    NodeFS.writeFileSync(pubkeyPath, keys.publicKeyPem, { mode: 0o600 });

    // 1. Immediate auto-deploy: waiting_for stays undefined during approval and during deploy execution.
    const autoJob = makeJob(fixture, "801", "thread-auto-clean", sha);
    let waitingInsideAutoApproval: string | undefined = "sentinel";
    const autoDeps: ShipQueueDeps = {
      ...fixture.deps,
      deployApprovalPubkeyPath: pubkeyPath,
      requestDeployApproval: async ({ deploy }) => {
        waitingInsideAutoApproval = readJob(fixture.root, autoJob.id)?.waiting_for;
        const signed = createSignedDeployApprovalEnvelope({
          repo: deploy.repo,
          env: "default",
          commitSha: deploy.sha,
          threadId: "thread-auto-clean",
          approvedVia: "t3-auto-deploy",
          privateKeyPem: keys.privateKeyPem,
          nowMs: Date.parse("2026-11-30T12:00:00.000Z"),
        });
        if (!signed.ok) throw new Error(signed.error);
        return { ok: true, env: "default", auto: true, approval: signed.envelope };
      },
    };
    await runPostMergeSync(autoDeps, autoJob, 95);
    expect(waitingInsideAutoApproval).toBeUndefined();
    expect(readJob(fixture.root, autoJob.id)?.deploy_exit).toBe(0);
    expect(readJob(fixture.root, autoJob.id)?.waiting_for).toBeUndefined();

    // 2. Slow manual approval (>250ms): waiting_for becomes "deploy" while waiting, then clears BEFORE deploy runs.
    const manualJob = makeJob(fixture, "802", "thread-manual-clean", sha);
    let waitingInsideManualApproval: string | undefined;
    const manualDeps: ShipQueueDeps = {
      ...fixture.deps,
      deployApprovalPubkeyPath: pubkeyPath,
      requestDeployApproval: async ({ deploy }) => {
        const jobDirPath = NodePath.join(fixture.root, "jobs", manualJob.id);
        await new Promise<void>((resolve) => {
          if (readJob(fixture.root, manualJob.id)?.waiting_for === "deploy") {
            resolve();
            return;
          }
          const watcher = NodeFS.watch(jobDirPath, () => {
            if (readJob(fixture.root, manualJob.id)?.waiting_for === "deploy") {
              watcher.close();
              resolve();
            }
          });
        });
        waitingInsideManualApproval = readJob(fixture.root, manualJob.id)?.waiting_for;
        const signed = createSignedDeployApprovalEnvelope({
          repo: deploy.repo,
          env: "default",
          commitSha: deploy.sha,
          threadId: "thread-manual-clean",
          approvedVia: "test:owner",
          privateKeyPem: keys.privateKeyPem,
          nowMs: Date.parse("2026-11-30T12:00:00.000Z"),
        });
        if (!signed.ok) throw new Error(signed.error);
        return { ok: true, env: "default", approval: signed.envelope };
      },
    };
    await runPostMergeSync(manualDeps, manualJob, 96);
    expect(waitingInsideManualApproval).toBe("deploy");
    expect(
      NodeFS.readFileSync(
        NodePath.join(fixture.root, "repos", "acme", "demo", "waiting-during-deploy.log"),
        "utf8",
      ),
    ).toBe(`${autoJob.id}:none\n${manualJob.id}:none\n`);
    expect(readJob(fixture.root, manualJob.id)?.deploy_exit).toBe(0);
    expect(readJob(fixture.root, manualJob.id)?.waiting_for).toBeUndefined();
  });

  it("anchors the deploy child PID before the deploy script executes any command and fires onDeployFinished after", async () => {
    const fixture = createFixture(
      ["ship_deploy=scripts/ship/ship-steps.sh deploy"],
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'marker="${SHIP_QUEUE_STATE}/anchored.flag"',
        'state=$( [ -f "$marker" ] && echo anchored || echo raced )',
        'printf "%s:%s\\n" "$$" "$state" > "${SHIP_QUEUE_STATE}/child-check.txt"',
        "",
      ].join("\n"),
    );
    const sha = runGit(fixture.primary, ["rev-parse", "HEAD"]);
    const keys = generateGuardSigningKeyPair();
    const pubkeyPath = NodePath.join(fixture.root, "guard-anchor.pub");
    NodeFS.writeFileSync(pubkeyPath, keys.publicKeyPem, { mode: 0o600 });

    const job = makeJob(fixture, "803", "thread-anchor", sha);
    let anchoredPid = 0;
    let finishedCalls = 0;
    let waitingDuringDeploy: string | undefined = "sentinel";
    let deployActiveDuringDeploy: boolean | undefined;
    const stateDir = NodePath.join(fixture.root, "repos", "acme", "demo");
    const deps: ShipQueueDeps = {
      ...fixture.deps,
      deployApprovalPubkeyPath: pubkeyPath,
      requestDeployApproval: async ({ deploy }) => {
        const signed = createSignedDeployApprovalEnvelope({
          repo: deploy.repo,
          env: "default",
          commitSha: deploy.sha,
          threadId: "thread-anchor",
          approvedVia: "test:owner",
          privateKeyPem: keys.privateKeyPem,
          nowMs: Date.parse("2026-11-30T12:00:00.000Z"),
        });
        if (!signed.ok) throw new Error(signed.error);
        return { ok: true, env: "default", approval: signed.envelope };
      },
      onDeployChildSpawned: async ({ childPid }) => {
        const live = readJob(fixture.root, job.id);
        waitingDuringDeploy = live?.waiting_for;
        deployActiveDuringDeploy = live?.deploy_active;
        await NodeFS.promises.mkdir(stateDir, { recursive: true });
        await NodeFS.promises.writeFile(NodePath.join(stateDir, "anchored.flag"), "1\n", "utf8");
        anchoredPid = childPid;
      },
      onDeployFinished: () => {
        finishedCalls += 1;
      },
    };
    await runPostMergeSync(deps, job, 97);
    expect(waitingDuringDeploy).toBeUndefined();
    expect(deployActiveDuringDeploy).toBe(true);
    expect(readJob(fixture.root, job.id)?.waiting_for).toBeUndefined();
    expect(readJob(fixture.root, job.id)?.deploy_active).toBeUndefined();
    expect(readJob(fixture.root, job.id)?.deploy_exit).toBe(0);
    expect(anchoredPid).toBeGreaterThan(1);
    expect(finishedCalls).toBe(1);
    const observed = NodeFS.readFileSync(NodePath.join(stateDir, "child-check.txt"), "utf8").trim();
    expect(observed).toBe(`${anchoredPid}:anchored`);
  });

  it("replaces a poisoned deploy-tree whose git common dir belongs to a different repository", async () => {
    const fixture = createFixture(
      ["ship_deploy=scripts/ship/ship-steps.sh deploy"],
      "#!/usr/bin/env bash\nexit 0\n",
    );
    const sha = runGit(fixture.primary, ["rev-parse", "HEAD"]);
    const deployTree = NodePath.join(fixture.root, "repos", "acme", "demo", "deploy-tree");

    // Pre-populate deploy-tree as a git worktree belonging to an unrelated repository.
    const foreign = NodePath.join(fixture.root, "foreign-repo");
    NodeFS.mkdirSync(foreign, { recursive: true });
    runGit(foreign, ["init", "-q", "-b", "main"]);
    runGit(foreign, ["config", "user.name", "Test"]);
    runGit(foreign, ["config", "user.email", "test@example.com"]);
    NodeFS.writeFileSync(NodePath.join(foreign, "README.md"), "foreign\n");
    runGit(foreign, ["add", "README.md"]);
    runGit(foreign, ["commit", "-q", "-m", "foreign init"]);
    NodeFS.mkdirSync(NodePath.dirname(deployTree), { recursive: true });
    runGit(foreign, ["worktree", "add", "--detach", "--force", deployTree, "HEAD"]);

    const prepared = await prepareCleanDeployWorktree({
      run: fixture.deps.run,
      primary: fixture.primary,
      sha,
      deployTree,
    });
    expect(prepared).toEqual({ ok: true });
    const actualCommon = NodeFS.realpathSync(
      runGit(deployTree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    );
    const primaryCommon = NodeFS.realpathSync(
      runGit(fixture.primary, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    );
    expect(actualCommon).toBe(primaryCommon);
    expect(runGit(deployTree, ["rev-parse", "HEAD"])).toBe(sha);
  });

  it("separates ship_deploy and ship_deploy_socials across default, socials, and default_and_socials", async () => {
    const fixture = createFixture(
      [
        "ship_deploy=scripts/ship/ship-steps.sh deploy",
        "ship_deploy_socials=scripts/ship/ship-steps.sh socials",
        "ship_deploy_gate=scripts/ship/ship-steps.sh gate",
      ],
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'if [ "${1:-}" = "gate" ]; then',
        '  echo "gate" >> "${SHIP_QUEUE_ROOT}/gate.log"',
        "  exit 0",
        "fi",
        'echo "${1:-}:${SHIP_QUEUE_DEPLOY_ENV:-gate}" >> "${SHIP_QUEUE_STATE}/steps.log"',
        'if [ "${1:-}" = "deploy" ] && [ -f "${SHIP_QUEUE_STATE}/fail-deploy" ]; then exit 9; fi',
        "",
      ].join("\n"),
    );
    const sha = runGit(fixture.primary, ["rev-parse", "HEAD"]);
    const stepsLog = NodePath.join(fixture.root, "repos", "acme", "demo", "steps.log");
    const gateLog = NodePath.join(fixture.root, "gate.log");
    const ioWithGate = { ...fixture.io, env: { ...fixture.io.env, GATE_LOG_FILE: gateLog } };

    // Omitted --env runs default deploy only and skips socials.
    expect(
      await runDeploySubcommand(fixture.root, [fixture.primary], ioWithGate, fixture.deps),
    ).toBe(0);
    expect(NodeFS.readFileSync(gateLog, "utf8").trim().split("\n")).toEqual(["gate"]);
    expect(NodeFS.readFileSync(stepsLog, "utf8").trim().split("\n")).toEqual(["deploy:default"]);
    expect(readRepoDeployState(fixture.root, "acme/demo")?.defaultSha).toBe(sha);
    expect(readRepoDeployState(fixture.root, "acme/demo")?.socialsSha).toBeUndefined();

    // --env default_and_socials stops before socials when default deploy fails.
    NodeFS.rmSync(stepsLog, { force: true });
    NodeFS.rmSync(gateLog, { force: true });
    NodeFS.mkdirSync(NodePath.dirname(stepsLog), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(fixture.root, "repos", "acme", "demo", "fail-deploy"), "");
    expect(
      await runDeploySubcommand(
        fixture.root,
        [fixture.primary, "--env", "default_and_socials"],
        ioWithGate,
        fixture.deps,
      ),
    ).toBe(9);
    expect(NodeFS.readFileSync(gateLog, "utf8").trim().split("\n")).toEqual(["gate"]);
    expect(NodeFS.readFileSync(stepsLog, "utf8").trim().split("\n")).toEqual(["deploy:default"]);
    expect(readRepoDeployState(fixture.root, "acme/demo")?.lastRun?.error).toContain(
      "(socials skipped)",
    );

    // --env default_and_socials runs default then socials and records both SHAs.
    NodeFS.rmSync(NodePath.join(fixture.root, "repos", "acme", "demo", "fail-deploy"), {
      force: true,
    });
    NodeFS.rmSync(stepsLog, { force: true });
    NodeFS.rmSync(gateLog, { force: true });
    expect(
      await runDeploySubcommand(
        fixture.root,
        [fixture.primary, "--env", "default_and_socials"],
        ioWithGate,
        fixture.deps,
      ),
    ).toBe(0);
    expect(NodeFS.readFileSync(gateLog, "utf8").trim().split("\n")).toEqual(["gate"]);
    expect(NodeFS.readFileSync(stepsLog, "utf8").trim().split("\n")).toEqual([
      "deploy:default",
      "socials:socials",
    ]);
    expect(readRepoDeployState(fixture.root, "acme/demo")?.defaultSha).toBe(sha);
    expect(readRepoDeployState(fixture.root, "acme/demo")?.socialsSha).toBe(sha);

    // Standalone socials-only repo skips deploy_gate and resolves omitted --env to socials.
    const socialsOnly = createFixture(
      [
        "ship_deploy_socials=scripts/ship/ship-steps.sh socials",
        "ship_deploy_gate=scripts/ship/ship-steps.sh gate",
      ],
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'if [ "${1:-}" = "gate" ]; then',
        '  echo "gate" >> "${SHIP_QUEUE_ROOT}/gate.log"',
        "  exit 0",
        "fi",
        'echo "${1:-}:${SHIP_QUEUE_DEPLOY_ENV:-gate}" >> "${SHIP_QUEUE_STATE}/steps.log"',
        "",
      ].join("\n"),
    );
    const socialsSha = runGit(socialsOnly.primary, ["rev-parse", "HEAD"]);
    const socialsGateLog = NodePath.join(socialsOnly.root, "gate.log");
    expect(
      await runDeploySubcommand(
        socialsOnly.root,
        [socialsOnly.primary],
        { ...socialsOnly.io, env: { ...socialsOnly.io.env, GATE_LOG_FILE: socialsGateLog } },
        socialsOnly.deps,
      ),
    ).toBe(0);
    expect(NodeFS.existsSync(socialsGateLog)).toBe(false);
    expect(
      NodeFS.readFileSync(
        NodePath.join(socialsOnly.root, "repos", "acme", "demo", "steps.log"),
        "utf8",
      )
        .trim()
        .split("\n"),
    ).toEqual(["socials:socials"]);
    expect(readRepoDeployState(socialsOnly.root, "acme/demo")?.socialsSha).toBe(socialsSha);
    expect(readRepoDeployState(socialsOnly.root, "acme/demo")?.defaultSha).toBeUndefined();
  });
});
