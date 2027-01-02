// oxlint-disable effecttsgo/node-builtin-import -- Real worktree integration tests for ratchet-aware rsi-manifest gating in ship-queue.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { houseStages, makeGuardProtocolGuard } from "./houseGate.ts";
import { createJob } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { currentProcessIdentity } from "./processIdentity.ts";
import {
  evaluateProtectedRsiManifests,
  evaluateRsiManifestApproval,
  resolveMrpRsiBin,
  RSI_MANIFEST_GATE_ID,
} from "./rsiManifestGate.ts";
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

function makeValidTier2Manifest(tests: ReadonlyArray<string>, atomicPromote = true) {
  return {
    schema: "mrp-rsi/v1",
    tier: 2,
    regime: "small-model",
    entrypoint: "scripts/rsi/cycle.py",
    rsiDir: "scripts/rsi",
    layers: {
      l0_execution: {
        runnerModule: "scripts/rsi/cycle.py",
        atomicPromote,
        timeoutHandling: true,
        contentHashing: true,
      },
      l1_data: {
        curationModule: "scripts/rsi/curate.py",
        groupSplitKey: "source_id",
        dataAccumulation: true,
      },
      l2_eval: {
        gateModule: "scripts/rsi/gate.py",
        statsModule: "scripts/rsi/stats.py",
        holdoutLedger: "state/holdout.json",
        maxHoldoutCandidates: 2,
        fixedAnchorSuites: ["anchor_a"],
        statMethod: "bootstrap",
        minPositives: 10,
        untunedFallback: true,
        cumulativeAnchorFloor: true,
      },
      l3_router: {
        calibrationFastPath: "scripts/rsi/cal.py",
        calibrationReplayMin: 200,
        biasAnchorMode: "gen0-clamped",
      },
      l4_adaptation: {
        trainModule: "scripts/rsi/train.py",
        interferenceControl: "gradient_projection",
        mergeStrategy: "none",
      },
      l5_memory: {
        memoryModule: "scripts/rsi/memory.py",
        attemptLedger: "state/attempts.jsonl",
        recordsRejects: true,
      },
      l6_search: {
        continuousSweeps: true,
        singleExplorerDefault: true,
      },
      l7_governance: {
        readOnlyLockedPaths: ["scripts/rsi/gate.py"],
        editableMetaPaths: [],
      },
    },
    antiPlaybook: {
      noDeadRegularizers: true,
      noUnboundedBiasRatchet: true,
      noMtimeOrSizeHash: true,
      noSameFamilyJudge: true,
      noSyntheticReplacement: true,
      noCoarseBitmaskGrid: true,
    },
    tests,
  };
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
    `${JSON.stringify(makeValidTier2Manifest(["scripts/rsi/test_a.py"]), null, 2)}\n`,
  );
  NodeFS.mkdirSync(NodePath.join(repoDir, "sub"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "sub", "rsi.json"),
    `${JSON.stringify(makeValidTier2Manifest(["sub/test_b.py"]), null, 2)}\n`,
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
      `${JSON.stringify(makeValidTier2Manifest(["scripts/rsi/test_a.py", "scripts/rsi/test_c.py"]), null, 2)}\n`,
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
      `${JSON.stringify(makeValidTier2Manifest([]), null, 2)}\n`,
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
      `${JSON.stringify(makeValidTier2Manifest(["scripts/rsi/test_a.py", "scripts/rsi/test_new.py"]), null, 2)}\n`,
    );
    NodeFS.writeFileSync(
      NodePath.join(repoDir, "sub", "rsi.json"),
      `${JSON.stringify(makeValidTier2Manifest([]), null, 2)}\n`,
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
      `${JSON.stringify(makeValidTier2Manifest(["scripts/rsi/test_a.py", "scripts/rsi/test_new.py"]), null, 2)}\n`,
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

  it("fails closed on missing binary, malformed/non-string JSON, manifest mismatch, NUL args, abort/timeout, wrong headSha/repo", async () => {
    const branch = "feat/1115-fail-closed";
    const { dir, repoDir, baseSha } = makeRsiRepo(branch);

    NodeFS.writeFileSync(
      NodePath.join(repoDir, "rsi.json"),
      `${JSON.stringify(makeValidTier2Manifest(["scripts/rsi/test_a.py", "scripts/rsi/test_x.py"]), null, 2)}\n`,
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

    const nulRef = await evaluateRsiManifestApproval({
      root: repoDir,
      baseRef: `${baseSha}\u0000`,
      tipSha: headSha,
      manifestPath: "rsi.json",
    });
    expect(nulRef.requiresApproval).toBe(true);

    const dashRoot = await evaluateRsiManifestApproval({
      root: "-bad-root",
      baseRef: baseSha,
      tipSha: headSha,
      manifestPath: "rsi.json",
    });
    expect(dashRoot.requiresApproval).toBe(true);

    const aborted = new AbortController();
    aborted.abort();
    const abortRes = await evaluateRsiManifestApproval({
      root: repoDir,
      baseRef: baseSha,
      tipSha: headSha,
      manifestPath: "rsi.json",
      signal: aborted.signal,
    });
    expect(abortRes.requiresApproval).toBe(true);

    const writeBin = (name: string, body: string) => {
      const p = NodePath.join(dir, name);
      NodeFS.writeFileSync(p, `#!/bin/sh\n${body}\n`);
      NodeFS.chmodSync(p, 0o755);
      return p;
    };

    const badJsonBin = writeBin("bad-json.sh", "echo 'not-json'\nexit 0");
    expect(
      (
        await evaluateRsiManifestApproval({
          root: repoDir,
          baseRef: baseSha,
          tipSha: headSha,
          manifestPath: "rsi.json",
          mrpRsiBin: badJsonBin,
        })
      ).requiresApproval,
    ).toBe(true);

    const nonStringErrBin = writeBin(
      "non-str.sh",
      'echo \'{"ok":true,"manifest":"rsi.json","errors":[""],"ratchetProblems":[]}\'\nexit 0',
    );
    expect(
      (
        await evaluateRsiManifestApproval({
          root: repoDir,
          baseRef: baseSha,
          tipSha: headSha,
          manifestPath: "rsi.json",
          mrpRsiBin: nonStringErrBin,
        })
      ).requiresApproval,
    ).toBe(true);

    const wrongManifestBin = writeBin(
      "wrong-manifest.sh",
      'echo \'{"ok":true,"manifest":"other/rsi.json","errors":[],"ratchetProblems":[]}\'\nexit 0',
    );
    expect(
      (
        await evaluateRsiManifestApproval({
          root: repoDir,
          baseRef: baseSha,
          tipSha: headSha,
          manifestPath: "rsi.json",
          mrpRsiBin: wrongManifestBin,
        })
      ).requiresApproval,
    ).toBe(true);

    const slowBin = writeBin("slow.sh", "sleep 2\nexit 0");
    expect(
      (
        await evaluateRsiManifestApproval({
          root: repoDir,
          baseRef: baseSha,
          tipSha: headSha,
          manifestPath: "rsi.json",
          mrpRsiBin: slowBin,
          signal: AbortSignal.timeout(80),
        })
      ).requiresApproval,
    ).toBe(true);

    const okBin = writeBin(
      "ok.sh",
      'echo \'{"ok":true,"manifest":"rsi.json","errors":[],"ratchetProblems":[]}\'\nexit 0',
    );
    expect(
      await evaluateRsiManifestApproval({
        root: repoDir,
        baseRef: baseSha,
        tipSha: headSha,
        manifestPath: "rsi.json",
        mrpRsiBin: okBin,
      }),
    ).toEqual({ requiresApproval: false, reasons: [] });

    const failBin = writeBin(
      "fail.sh",
      'echo \'{"ok":false,"manifest":"rsi.json","errors":[],"ratchetProblems":["rsi.json: tests dropped x"]}\'\nexit 1',
    );
    expect(
      await evaluateRsiManifestApproval({
        root: repoDir,
        baseRef: baseSha,
        tipSha: headSha,
        manifestPath: "rsi.json",
        mrpRsiBin: failBin,
      }),
    ).toEqual({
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

  it("caches requiresApproval=true per commit, never caches pass, and enforces shared deadline", async () => {
    const cache = new Map();
    let calls = 0;
    const res1 = await evaluateProtectedRsiManifests({
      worktree: "/tmp/wt",
      baseRef: "main",
      tipSha: "a".repeat(40),
      repo: "acme/repo",
      rsiPaths: ["rsi.json"],
      cache,
      timeoutMs: 5_000,
      evaluate: async () => {
        calls += 1;
        return { requiresApproval: true, reasons: ["dropped test"] };
      },
    });
    const res2 = await evaluateProtectedRsiManifests({
      worktree: "/tmp/wt",
      baseRef: "main",
      tipSha: "a".repeat(40),
      repo: "acme/repo",
      rsiPaths: ["rsi.json"],
      cache,
      timeoutMs: 5_000,
      evaluate: async () => {
        calls += 1;
        return { requiresApproval: true, reasons: ["dropped test"] };
      },
    });
    expect(calls).toBe(1);
    expect(res1.firstReason).toBe("rsi.json ratchet: dropped test");
    expect(res2.firstReason).toBe("rsi.json ratchet: dropped test");

    let passCalls = 0;
    for (let i = 0; i < 2; i += 1) {
      await evaluateProtectedRsiManifests({
        worktree: "/tmp/wt",
        baseRef: "main",
        tipSha: "b".repeat(40),
        repo: "acme/repo",
        rsiPaths: ["rsi.json"],
        cache,
        timeoutMs: 5_000,
        evaluate: async () => {
          passCalls += 1;
          return { requiresApproval: false, reasons: [] };
        },
      });
    }
    expect(passCalls).toBe(2);

    const budgetCache = new Map();
    let seen = 0;
    let fakeNow = 1_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => fakeNow);
    try {
      const budgetRes = await evaluateProtectedRsiManifests({
        worktree: "/tmp/wt",
        baseRef: "main",
        tipSha: "c".repeat(40),
        repo: "acme/repo",
        rsiPaths: ["a/rsi.json", "b/rsi.json"],
        cache: budgetCache,
        timeoutMs: 40,
        evaluate: async () => {
          seen += 1;
          fakeNow += 60;
          return { requiresApproval: false, reasons: [] };
        },
      });
      expect(seen).toBe(1);
      expect(budgetRes.excludedPaths).toEqual(["a/rsi.json"]);
      expect(budgetRes.firstReason).toContain("timed out");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("never excludes rsi.json inside higher-precedence protected directories such as packages/host-guards/", async () => {
    const branch = "feat/1115-precedence";
    const { repoDir, baseSha } = makeRsiRepo(branch);

    NodeFS.mkdirSync(NodePath.join(repoDir, "packages", "host-guards"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(repoDir, "packages", "host-guards", "rsi.json"),
      `${JSON.stringify(makeValidTier2Manifest(["scripts/rsi/test_a.py"]), null, 2)}\n`,
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "add rsi.json under host-guards"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    let evaluated = false;
    const guard = makeGuardProtocolGuard({
      evaluateRsiManifest: async () => {
        evaluated = true;
        return { requiresApproval: false, reasons: [] };
      },
    });
    const bundle = await guard.inspect({
      worktree: repoDir,
      branch,
      baseRef: baseSha,
      headSha,
      repo: "acme-fixture/sample-repo",
    });
    expect(evaluated).toBe(false);
    expect(bundle?.protected_paths).toEqual(["packages/host-guards/rsi.json"]);
    expect(bundle?.gates).toEqual([
      { gate_id: "host-guards", reason: "host-guards policy modified" },
    ]);
  });

  const resolvedMrpRsi = resolveMrpRsiBin();
  const hasRealMrpRsi = resolvedMrpRsi.includes(NodePath.sep)
    ? NodeFS.existsSync(resolvedMrpRsi)
    : NodeChildProcess.spawnSync(resolvedMrpRsi, ["--help"], { stdio: "ignore" }).status === 0;

  it.skipIf(!hasRealMrpRsi)(
    "defeats git replace and fails closed on deleted/symlink rsi.json against real mrp-rsi",
    async () => {
      const mrpBin = resolvedMrpRsi;

      const branch = "feat/1115-real-mrp-rsi";
      const { repoDir, baseSha } = makeRsiRepo(branch);

      // Loosen rsi.json, then forge a git replace object pointing to a tightened blob.
      const tightenedContent = `${JSON.stringify(
        makeValidTier2Manifest(["scripts/rsi/test_a.py", "scripts/rsi/test_extra.py"], true),
        null,
        2,
      )}\n`;
      const tightRes = NodeChildProcess.spawnSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: repoDir,
        input: tightenedContent,
        encoding: "utf8",
      });
      expect(tightRes.status).toBe(0);
      const tightOid = tightRes.stdout.trim();

      NodeFS.writeFileSync(
        NodePath.join(repoDir, "rsi.json"),
        `${JSON.stringify(makeValidTier2Manifest(["scripts/rsi/test_a.py"], false), null, 2)}\n`,
      );
      git(repoDir, ["add", "rsi.json"]);
      git(repoDir, ["commit", "-m", "loosen atomicPromote"]);
      const looseSha = git(repoDir, ["rev-parse", "HEAD"]);
      const looseBlobOid = git(repoDir, ["rev-parse", `${looseSha}:rsi.json`]);
      git(repoDir, ["replace", looseBlobOid, tightOid]);

      const replaceDecision = await evaluateRsiManifestApproval({
        root: repoDir,
        baseRef: baseSha,
        tipSha: looseSha,
        manifestPath: "rsi.json",
        mrpRsiBin: mrpBin,
      });
      expect(replaceDecision.requiresApproval).toBe(true);
      expect(replaceDecision.reasons.join(" ")).toContain("atomicPromote");

      // Deleted rsi.json fails closed.
      NodeFS.unlinkSync(NodePath.join(repoDir, "rsi.json"));
      git(repoDir, ["add", "-u", "rsi.json"]);
      git(repoDir, ["commit", "-m", "delete rsi.json"]);
      const delSha = git(repoDir, ["rev-parse", "HEAD"]);
      const delDecision = await evaluateRsiManifestApproval({
        root: repoDir,
        baseRef: baseSha,
        tipSha: delSha,
        manifestPath: "rsi.json",
        mrpRsiBin: mrpBin,
      });
      expect(delDecision.requiresApproval).toBe(true);

      // Symlink rsi.json fails closed.
      NodeFS.symlinkSync("sub/rsi.json", NodePath.join(repoDir, "rsi.json"));
      git(repoDir, ["add", "rsi.json"]);
      git(repoDir, ["commit", "-m", "symlink rsi.json"]);
      const symSha = git(repoDir, ["rev-parse", "HEAD"]);
      const symDecision = await evaluateRsiManifestApproval({
        root: repoDir,
        baseRef: baseSha,
        tipSha: symSha,
        manifestPath: "rsi.json",
        mrpRsiBin: mrpBin,
      });
      expect(symDecision.requiresApproval).toBe(true);
    },
  );
});
