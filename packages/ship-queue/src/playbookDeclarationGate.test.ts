// oxlint-disable effecttsgo/node-builtin-import -- Real worktree integration tests for ratchet-aware playbook-declaration gating in ship-queue.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { evaluatePlaybookDeclarationApproval } from "@t3tools/playbook/checks";

import { houseStages, makeGuardProtocolGuard } from "./houseGate.ts";
import { createJob } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { currentProcessIdentity } from "./processIdentity.ts";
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

function makeV7Repo(branch: string) {
  const dir = makeTempDir("sq-pb-gate-");
  const repoDir = NodePath.join(dir, "repo");
  const queueRoot = NodePath.join(dir, "queue");
  NodeFS.mkdirSync(repoDir, { recursive: true });
  NodeFS.mkdirSync(queueRoot, { recursive: true });

  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.email", "test@example.com"]);
  git(repoDir, ["config", "user.name", "Test User"]);
  git(repoDir, ["remote", "add", "origin", "https://github.com/acme-fixture/sample-repo.git"]);

  NodeFS.mkdirSync(NodePath.join(repoDir, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(repoDir, "src", "app.ts"), "export const ok = true;\n");
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "playbook.json"),
    JSON.stringify(
      {
        contracts: {
          size: { command: "python3 scripts/size.py", maxLines: 500 },
          tools: { steps: [{ name: "lint", class: "lint", run: "echo ok" }] },
          optimization: { none: "cli tool" },
        },
        ci: { always: ["playbook"] },
      },
      null,
      2,
    ) + "\n",
  );
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "v7 base"]);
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

describe("ship-queue ratchet-aware playbook-declaration gate", () => {
  it("passes a Playbook 7 -> Playbook 8 migration without owner approval", async () => {
    const branch = "chore/373-migrate-playbook-8";
    const { repoDir, queueRoot, baseSha } = makeV7Repo(branch);

    NodeFS.writeFileSync(
      NodePath.join(repoDir, "playbook.json"),
      JSON.stringify(
        {
          evidenceDir: ".playbook/evidence",
          contracts: {
            size: { evidence: ".playbook/evidence/size.json", maxLines: 500 },
            tools: { evidence: ".playbook/evidence/tools.json" },
            optimization: { none: "cli tool" },
          },
          ci: { evidence: ".playbook/evidence/ci.json", always: ["playbook"] },
        },
        null,
        2,
      ) + "\n",
    );
    git(repoDir, ["add", "playbook.json"]);
    git(repoDir, ["commit", "-m", "migrate playbook.json to v8"]);

    const guard = makeGuardProtocolGuard({
      evaluatePlaybookDeclaration: ({ root, baseRef }) =>
        evaluatePlaybookDeclarationApproval({ root, baseRef, bypasses: {} }),
    });
    const bundle = await guard.inspect({ worktree: repoDir, branch, baseRef: baseSha });
    expect(bundle).toBeUndefined();

    const headSha = git(repoDir, ["rev-parse", "HEAD"]);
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
        title: "chore: migrate playbook to v8",
      },
      "Closes #373\n",
      { now: () => "2026-01-01T00:00:00.000Z" },
    );
    const result = await houseStages(makeHouseDeps(queueRoot, guard), job, baseSha);
    expect(result).toEqual({ kind: "pass" });
  });

  it("still requires owner approval when playbook.json loosens, with the ratchet reason", async () => {
    const branch = "feat/99-drop-tools";
    const { repoDir, queueRoot, baseSha } = makeV7Repo(branch);

    NodeFS.writeFileSync(
      NodePath.join(repoDir, "playbook.json"),
      JSON.stringify(
        {
          evidenceDir: ".playbook/evidence",
          contracts: {
            size: { evidence: ".playbook/evidence/size.json", maxLines: 500 },
            optimization: { none: "cli tool" },
          },
          ci: { evidence: ".playbook/evidence/ci.json", always: ["playbook"] },
        },
        null,
        2,
      ) + "\n",
    );
    git(repoDir, ["add", "playbook.json"]);
    git(repoDir, ["commit", "-m", "drop tools contract"]);

    const requestedBundles: string[] = [];
    const baseGuard = makeGuardProtocolGuard({
      evaluatePlaybookDeclaration: ({ root, baseRef }) =>
        evaluatePlaybookDeclarationApproval({ root, baseRef, bypasses: {} }),
    });
    const guard: typeof baseGuard = {
      inspect: baseGuard.inspect,
      check: async () => ({ ok: false, reason: "no grant" }),
      request: async ({ bundle }) => {
        requestedBundles.push(bundle.gates.map((g) => `${g.gate_id}:${g.reason}`).join(";"));
        return { ok: true };
      },
    };

    const bundle = await guard.inspect({ worktree: repoDir, branch, baseRef: baseSha });
    expect(bundle?.protected_paths).toEqual(["playbook.json"]);
    expect(bundle?.gates).toEqual([
      { gate_id: "playbook-declaration", reason: "playbook.json ratchet: contract tools removed" },
    ]);

    const headSha = git(repoDir, ["rev-parse", "HEAD"]);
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
        title: "feat: drop tools",
      },
      "Closes #99\n",
      { now: () => "2026-01-01T00:00:00.000Z" },
    );
    const result = await houseStages(makeHouseDeps(queueRoot, guard), job, baseSha, headSha);
    expect(result.kind).toBe("action");
    expect(requestedBundles).toEqual([
      "playbook-declaration:playbook.json ratchet: contract tools removed",
    ]);
  });

  it("keeps other protected diffs when playbook.json only tightens", async () => {
    const branch = "chore/374-migrate-and-workflow";
    const { repoDir, baseSha } = makeV7Repo(branch);

    NodeFS.writeFileSync(
      NodePath.join(repoDir, "playbook.json"),
      JSON.stringify(
        {
          evidenceDir: ".playbook/evidence",
          contracts: {
            size: { evidence: ".playbook/evidence/size.json", maxLines: 450 },
            tools: { evidence: ".playbook/evidence/tools.json" },
            optimization: { none: "cli tool" },
          },
          ci: { evidence: ".playbook/evidence/ci.json", always: ["playbook"] },
        },
        null,
        2,
      ) + "\n",
    );
    NodeFS.mkdirSync(NodePath.join(repoDir, ".github", "workflows"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(repoDir, ".github", "workflows", "ci.yml"), "name: ci\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "migrate playbook.json and add workflow"]);

    const guard = makeGuardProtocolGuard({
      evaluatePlaybookDeclaration: ({ root, baseRef }) =>
        evaluatePlaybookDeclarationApproval({ root, baseRef, bypasses: {} }),
    });
    const bundle = await guard.inspect({ worktree: repoDir, branch, baseRef: baseSha });
    expect(bundle?.protected_paths).toEqual([".github/workflows/ci.yml"]);
    expect(bundle?.gates).toEqual([{ gate_id: "ci-workflow", reason: "CI workflow modified" }]);
  });

  it("fails closed when playbook.json is deleted or evaluator throws", async () => {
    const branch = "chore/375-delete-playbook";
    const { repoDir, baseSha } = makeV7Repo(branch);

    NodeFS.rmSync(NodePath.join(repoDir, "playbook.json"));
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "delete playbook.json"]);

    const guard = makeGuardProtocolGuard({
      evaluatePlaybookDeclaration: ({ root, baseRef }) =>
        evaluatePlaybookDeclarationApproval({ root, baseRef, bypasses: {} }),
    });
    const deletedBundle = await guard.inspect({ worktree: repoDir, branch, baseRef: baseSha });
    expect(deletedBundle?.protected_paths).toEqual(["playbook.json"]);
    expect(deletedBundle?.gates[0]?.gate_id).toBe("playbook-declaration");

    const throwingGuard = makeGuardProtocolGuard({
      evaluatePlaybookDeclaration: async () => {
        throw new Error("boom");
      },
    });
    const failClosed = await throwingGuard.inspect({ worktree: repoDir, branch, baseRef: baseSha });
    expect(failClosed?.protected_paths).toEqual(["playbook.json"]);
  });

  it("caches requiresApproval=true per commit, never caches pass, and fails closed if headSha drifts", async () => {
    const branch = "chore/376-cache-and-pin";
    const { repoDir, baseSha } = makeV7Repo(branch);

    NodeFS.writeFileSync(
      NodePath.join(repoDir, "playbook.json"),
      JSON.stringify(
        {
          evidenceDir: ".playbook/evidence",
          contracts: {
            size: { evidence: ".playbook/evidence/size.json", maxLines: 500 },
            tools: { evidence: ".playbook/evidence/tools.json" },
            optimization: { none: "cli tool" },
          },
          ci: { evidence: ".playbook/evidence/ci.json", always: ["playbook"] },
        },
        null,
        2,
      ) + "\n",
    );
    git(repoDir, ["add", "playbook.json"]);
    git(repoDir, ["commit", "-m", "migrate playbook.json"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    let calls = 0;
    const guard = makeGuardProtocolGuard({
      evaluatePlaybookDeclaration: async ({ root, baseRef, tipSha, ownRepo, signal }) => {
        calls += 1;
        expect(tipSha).toBe(headSha);
        expect(ownRepo).toBe("acme-fixture/sample-repo");
        expect(signal).toBeDefined();
        return evaluatePlaybookDeclarationApproval({
          root,
          baseRef,
          tipSha,
          ownRepo,
          bypasses: {},
        });
      },
    });

    // Passage (requiresApproval=false) is never cached so live issue checks stay fresh.
    const first = await guard.inspect({
      worktree: repoDir,
      branch,
      baseRef: baseSha,
      headSha,
      repo: "acme-fixture/sample-repo",
    });
    const second = await guard.inspect({
      worktree: repoDir,
      branch,
      baseRef: baseSha,
      headSha,
      repo: "acme-fixture/sample-repo",
    });
    expect(first).toBeUndefined();
    expect(second).toBeUndefined();
    expect(calls).toBe(2);

    // Mismatched headSha or repo alias must fail closed without trusting the ratchet.
    const drifted = await guard.inspect({
      worktree: repoDir,
      branch,
      baseRef: baseSha,
      headSha: baseSha,
      repo: "acme-fixture/sample-repo",
    });
    expect(drifted?.protected_paths).toEqual(["playbook.json"]);
    const wrongRepo = await guard.inspect({
      worktree: repoDir,
      branch,
      baseRef: baseSha,
      headSha,
      repo: "other-org/other-repo",
    });
    expect(wrongRepo?.protected_paths).toEqual(["playbook.json"]);
    expect(calls).toBe(2);

    // Approval-required decisions ARE cached per commit so parked-job polls do not spam gh.
    let denyCalls = 0;
    const denyGuard = makeGuardProtocolGuard({
      evaluatePlaybookDeclaration: async () => {
        denyCalls += 1;
        return {
          requiresApproval: true,
          reasons: ["ci.secrets added credential(s): API_KEY (§1.5)"],
        };
      },
    });
    const deny1 = await denyGuard.inspect({ worktree: repoDir, branch, baseRef: baseSha, headSha });
    const deny2 = await denyGuard.inspect({ worktree: repoDir, branch, baseRef: baseSha, headSha });
    expect(deny1?.gates[0]?.reason).toBe(
      "playbook.json ratchet: ci.secrets added credential(s): API_KEY (§1.5)",
    );
    expect(deny2?.gates[0]?.reason).toBe(deny1?.gates[0]?.reason);
    expect(denyCalls).toBe(1);

    // Switching HEAD away while evaluation returns requiresApproval=true must never drop initial.
    const mutatingGuard = makeGuardProtocolGuard({
      evaluatePlaybookDeclaration: async () => {
        git(repoDir, ["checkout", "-q", "main"]);
        return { requiresApproval: true, reasons: ["contract tools removed"] };
      },
    });
    const retained = await mutatingGuard.inspect({
      worktree: repoDir,
      branch,
      baseRef: baseSha,
      headSha,
      repo: "acme-fixture/sample-repo",
    });
    expect(retained?.protected_paths).toEqual(["playbook.json"]);
    expect(retained?.commit_sha).toBe(headSha);
    expect(retained?.gates).toEqual([
      { gate_id: "playbook-declaration", reason: "playbook.json ratchet: contract tools removed" },
    ]);
  });
});
