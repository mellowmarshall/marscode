// oxlint-disable effecttsgo/node-builtin-import -- Real worktree integration tests for ratchet-aware rsi-manifest gating in ship-queue.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { houseStages, makeGuardProtocolGuard } from "./houseGate.ts";
import { createJob } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { currentProcessIdentity } from "./processIdentity.ts";
import { evaluateRsiManifestApproval, RSI_MANIFEST_GATE_ID } from "./rsiManifestGate.ts";
import { stepApprovalEnv } from "./stepEnv.ts";
import type { ShipForge, ShipQueueDeps } from "./types.ts";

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

function makeRsiRepo(branch: string) {
  const dir = makeTempDir("sq-rsi-gate-");
  const repoDir = NodePath.join(dir, "repo");
  const queueRoot = NodePath.join(dir, "queue");
  NodeFS.mkdirSync(repoDir, { recursive: true });
  NodeFS.mkdirSync(queueRoot, { recursive: true });

  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.email", "test@example.com"]);
  git(repoDir, ["config", "user.name", "Test User"]);
  git(repoDir, ["remote", "add", "origin", "https://github.com/acme-fixture/sample-repo.git"]);

  NodeFS.writeFileSync(
    NodePath.join(repoDir, "rsi.json"),
    `${JSON.stringify({ schema: "mrp-rsi/v1", tier: 2, tests: ["scripts/rsi/test_a.py"] }, null, 2)}\n`,
  );
  NodeFS.mkdirSync(NodePath.join(repoDir, "sub"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "sub", "rsi.json"),
    `${JSON.stringify({ schema: "mrp-rsi/v1", tier: 2, tests: ["sub/test_b.py"] }, null, 2)}\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "playbook.json"),
    `${JSON.stringify({ contracts: { size: { maxLines: 500 } }, ci: { always: ["playbook"] } }, null, 2)}\n`,
  );
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "base"]);
  const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
  git(repoDir, ["checkout", "-b", branch]);

  return { dir, repoDir, queueRoot, baseSha };
}

function makeHouseDeps(
  queueRoot: string,
  guard: ReturnType<typeof makeGuardProtocolGuard>,
): ShipQueueDeps {
  const unusedForge: ShipForge = {
    isPullRequestMerged: async () => false,
    findOpenPullRequest: async () => null,
    createPullRequest: async () => ({ number: 1 }),
    mergePullRequest: async () => ({ exitCode: 0, message: "merged" }),
  };
  return {
    root: queueRoot,
    run: nodeProcessRunner,
    forge: unusedForge,
    guard,
    secretScan: async () => [],
    hygieneScan: async () => ({ kind: "pass", log: "hygiene: clean" }),
    commentHygieneScan: async () => ({ ok: true }),
    clock: { now: () => "2026-01-01T00:00:00.000Z" },
    isProcessAlive: () => true,
    self: currentProcessIdentity(),
    watcherWaitMs: 1000,
  };
}

describe("ship-queue ratchet-aware rsi-manifest gate", () => {
  it("passes tightening-only rsi.json edits without owner approval", async () => {
    const branch = "feat/1115-tighten-rsi";
    const { repoDir, queueRoot, baseSha } = makeRsiRepo(branch);

    NodeFS.writeFileSync(
      NodePath.join(repoDir, "rsi.json"),
      `${JSON.stringify(
        {
          schema: "mrp-rsi/v1",
          tier: 2,
          tests: ["scripts/rsi/test_a.py", "scripts/rsi/test_c.py"],
        },
        null,
        2,
      )}\n`,
    );
    git(repoDir, ["add", "rsi.json"]);
    git(repoDir, ["commit", "-m", "tighten rsi.json"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    const guard = makeGuardProtocolGuard({
      evaluateRsiManifest: async () => ({ requiresApproval: false, reasons: [] }),
    });
    expect(
      await guard.inspect({
        worktree: repoDir,
        branch,
        baseRef: baseSha,
        headSha,
        repo: "acme-fixture/sample-repo",
      }),
    ).toBeUndefined();

    const { record: job } = createJob(
      queueRoot,
      {
        repo: "acme-fixture/sample-repo",
        primary: repoDir,
        worktree: repoDir,
        branch,
        base_branch: "main",
        remote: "origin",
        head_sha: headSha,
        title: "tighten rsi.json",
      },
      "Closes #1115\n",
      { now: () => "2026-01-01T00:00:00.000Z" },
    );
    const res = await houseStages(makeHouseDeps(queueRoot, guard), job, baseSha);
    expect(res).toEqual({ kind: "pass" });
  });

  it("requires owner approval with rsi-manifest gate and ratchet reason when rsi.json loosens", async () => {
    const branch = "fix/469-retire-rsi-test";
    const { repoDir, baseSha } = makeRsiRepo(branch);

    NodeFS.writeFileSync(
      NodePath.join(repoDir, "rsi.json"),
      `${JSON.stringify({ schema: "mrp-rsi/v1", tier: 2, tests: [] }, null, 2)}\n`,
    );
    git(repoDir, ["add", "rsi.json"]);
    git(repoDir, ["commit", "-m", "retire obsolete rsi test"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    const guard = makeGuardProtocolGuard({
      evaluateRsiManifest: async () => ({
        requiresApproval: true,
        reasons: ["rsi.json: tests dropped scripts/rsi/test_a.py"],
      }),
    });
    const bundle = await guard.inspect({
      worktree: repoDir,
      branch,
      baseRef: baseSha,
      headSha,
      repo: "acme-fixture/sample-repo",
    });
    expect(bundle?.protected_paths).toEqual(["rsi.json"]);
    expect(bundle?.gates).toEqual([
      {
        gate_id: RSI_MANIFEST_GATE_ID,
        reason: "rsi.json ratchet: rsi.json: tests dropped scripts/rsi/test_a.py",
      },
    ]);

    const env = stepApprovalEnv({
      ownerApproved: true,
      approvedGates: bundle?.gates.map((g) => g.gate_id),
    });
    expect(env).toEqual({
      SHIP_QUEUE_OWNER_APPROVED: "1",
      SHIP_QUEUE_APPROVED_GATES: "rsi-manifest",
    });
  });

  it("excludes tightened rsi.json while keeping loosened nested rsi.json", async () => {
    const branch = "feat/1115-mixed-rsi";
    const { repoDir, baseSha } = makeRsiRepo(branch);

    NodeFS.writeFileSync(
      NodePath.join(repoDir, "rsi.json"),
      `${JSON.stringify(
        {
          schema: "mrp-rsi/v1",
          tier: 2,
          tests: ["scripts/rsi/test_a.py", "scripts/rsi/test_new.py"],
        },
        null,
        2,
      )}\n`,
    );
    NodeFS.writeFileSync(
      NodePath.join(repoDir, "sub", "rsi.json"),
      `${JSON.stringify({ schema: "mrp-rsi/v1", tier: 2, tests: [] }, null, 2)}\n`,
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "mixed rsi edits"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    const guard = makeGuardProtocolGuard({
      evaluateRsiManifest: async ({ manifestPath }) =>
        manifestPath === "rsi.json"
          ? { requiresApproval: false, reasons: [] }
          : { requiresApproval: true, reasons: ["sub/rsi.json: tests dropped sub/test_b.py"] },
    });
    const bundle = await guard.inspect({
      worktree: repoDir,
      branch,
      baseRef: baseSha,
      headSha,
      repo: "acme-fixture/sample-repo",
    });
    expect(bundle?.protected_paths).toEqual(["sub/rsi.json"]);
    expect(bundle?.gates).toEqual([
      {
        gate_id: RSI_MANIFEST_GATE_ID,
        reason: "rsi.json ratchet: sub/rsi.json: tests dropped sub/test_b.py",
      },
    ]);
  });

  it("excludes both tightened playbook.json and tightened rsi.json together", async () => {
    const branch = "feat/1115-tighten-both";
    const { repoDir, baseSha } = makeRsiRepo(branch);

    NodeFS.writeFileSync(
      NodePath.join(repoDir, "rsi.json"),
      `${JSON.stringify(
        {
          schema: "mrp-rsi/v1",
          tier: 2,
          tests: ["scripts/rsi/test_a.py", "scripts/rsi/test_new.py"],
        },
        null,
        2,
      )}\n`,
    );
    NodeFS.writeFileSync(
      NodePath.join(repoDir, "playbook.json"),
      `${JSON.stringify({ contracts: { size: { maxLines: 450 } }, ci: { always: ["playbook"] } }, null, 2)}\n`,
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "tighten both"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    const guard = makeGuardProtocolGuard({
      evaluatePlaybookDeclaration: async () => ({ requiresApproval: false, reasons: [] }),
      evaluateRsiManifest: async () => ({ requiresApproval: false, reasons: [] }),
    });
    expect(
      await guard.inspect({
        worktree: repoDir,
        branch,
        baseRef: baseSha,
        headSha,
        repo: "acme-fixture/sample-repo",
      }),
    ).toBeUndefined();
  });

  it("fails closed on missing mrp-rsi binary, malformed JSON, mismatched headSha, or wrong repo", async () => {
    const branch = "feat/1115-fail-closed";
    const { dir, repoDir, baseSha } = makeRsiRepo(branch);

    NodeFS.writeFileSync(
      NodePath.join(repoDir, "rsi.json"),
      `${JSON.stringify(
        {
          schema: "mrp-rsi/v1",
          tier: 2,
          tests: ["scripts/rsi/test_a.py", "scripts/rsi/test_x.py"],
        },
        null,
        2,
      )}\n`,
    );
    git(repoDir, ["add", "rsi.json"]);
    git(repoDir, ["commit", "-m", "tighten"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    const missing = await evaluateRsiManifestApproval({
      root: repoDir,
      baseRef: baseSha,
      tipSha: headSha,
      manifestPath: "rsi.json",
      mrpRsiBin: NodePath.join(dir, "no-such-mrp-rsi"),
    });
    expect(missing.requiresApproval).toBe(true);

    const badBin = NodePath.join(dir, "fake-mrp-rsi.sh");
    NodeFS.writeFileSync(badBin, "#!/bin/sh\necho 'not-json'\nexit 0\n");
    NodeFS.chmodSync(badBin, 0o755);
    const badJson = await evaluateRsiManifestApproval({
      root: repoDir,
      baseRef: baseSha,
      tipSha: headSha,
      manifestPath: "rsi.json",
      mrpRsiBin: badBin,
    });
    expect(badJson.requiresApproval).toBe(true);

    const okBin = NodePath.join(dir, "ok-mrp-rsi.sh");
    NodeFS.writeFileSync(
      okBin,
      '#!/bin/sh\necho \'{"ok":true,"manifest":"rsi.json","errors":[],"ratchetProblems":[]}\'\nexit 0\n',
    );
    NodeFS.chmodSync(okBin, 0o755);
    const okRes = await evaluateRsiManifestApproval({
      root: repoDir,
      baseRef: baseSha,
      tipSha: headSha,
      manifestPath: "rsi.json",
      mrpRsiBin: okBin,
    });
    expect(okRes).toEqual({ requiresApproval: false, reasons: [] });

    const failBin = NodePath.join(dir, "fail-mrp-rsi.sh");
    NodeFS.writeFileSync(
      failBin,
      '#!/bin/sh\necho \'{"ok":false,"manifest":"rsi.json","errors":[],"ratchetProblems":["rsi.json: tests dropped x"]}\'\nexit 1\n',
    );
    NodeFS.chmodSync(failBin, 0o755);
    const failRes = await evaluateRsiManifestApproval({
      root: repoDir,
      baseRef: baseSha,
      tipSha: headSha,
      manifestPath: "rsi.json",
      mrpRsiBin: failBin,
    });
    expect(failRes).toEqual({
      requiresApproval: true,
      reasons: ["rsi.json: tests dropped x"],
    });

    const guard = makeGuardProtocolGuard({
      evaluateRsiManifest: async () => ({ requiresApproval: false, reasons: [] }),
    });
    const wrongHead = await guard.inspect({
      worktree: repoDir,
      branch,
      baseRef: baseSha,
      headSha: "0".repeat(40),
      repo: "acme-fixture/sample-repo",
    });
    expect(wrongHead?.protected_paths).toEqual(["rsi.json"]);

    const wrongRepo = await guard.inspect({
      worktree: repoDir,
      branch,
      baseRef: baseSha,
      headSha,
      repo: "other-org/other-repo",
    });
    expect(wrongRepo?.protected_paths).toEqual(["rsi.json"]);
  });
});
