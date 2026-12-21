// oxlint-disable effecttsgo/node-builtin-import -- RSI contract, detector, evaluator, ratchet, and CLI tests over real temp git repos.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { starterShape } from "@t3tools/fleet";
import { afterEach, describe, expect, it } from "vite-plus/test";

import rsiSchemaJson from "../schema/rsi.schema.json" with { type: "json" };
import { runCheck } from "./checks.ts";
import { runPlaybookCli } from "./cli.ts";
import { assertSupportedSchema } from "./declarationSchema.ts";
import { declarationRatchet } from "./ratchet.ts";
import { resolveTree } from "./git.ts";
import { detectAiWork } from "./rsiDetect.ts";
import { evaluateRsiManifest } from "./rsiEvaluate.ts";
import { listRsiModules } from "./rsiPythonScan.ts";
import { loadRsiManifest, type RsiManifest } from "./rsiSchema.ts";
import {
  cleanupTempDirs,
  evidenceDeclaration,
  FIXED_TODAY,
  makeFixtureRepo,
  NO_BROKER_ENV,
  writeEvidence,
} from "./testing/fixtureRepo.ts";

afterEach(cleanupTempDirs);

function writeValidTier2RsiRepo() {
  const repo = makeFixtureRepo("pb-rsi-");
  repo.writeJson("fleet.json", starterShape("sample-repo"));
  repo.write(
    "scripts/rsi/runner.py",
    [
      "import subprocess",
      "def run_eval():",
      "    try:",
      "        return subprocess.run(['true'], timeout=30, check=False)",
      "    except subprocess.TimeoutExpired:",
      "        return None",
      "def check_judge_sla(backlog):",
      "    max_unjudged_backlog = 500",
      "    if backlog > max_unjudged_backlog:",
      "        return 'skipped_judge_stale'",
      "    return 'ok'",
      "",
    ].join("\n"),
  );
  repo.write(
    "scripts/rsi/remote.py",
    [
      "def run_remote():",
      "    try:",
      "        return True",
      "    finally:",
      "        pass",
      "",
    ].join("\n"),
  );
  repo.write(
    "scripts/rsi/promote.py",
    [
      "import os",
      "def promote(src, dst, prev_target):",
      "    try:",
      "        os.replace(src, dst)",
      "    except Exception:",
      "        os.replace(prev_target, dst)",
      "        raise  # rollback",
      "",
    ].join("\n"),
  );
  repo.write(
    "scripts/rsi/curate.py",
    [
      "def split(rows):",
      "    return [r['session_id'] for r in rows]",
      "LEDGER = 'holdout_ledger.json'",
      "",
    ].join("\n"),
  );
  repo.write("scripts/rsi/pruner.py", ["def prune_old(paths):", "    return paths", ""].join("\n"));
  repo.write(
    "scripts/rsi/judge.py",
    ["def judge_batch(items):", "    max_judge_age_days = 7", "    return items", ""].join("\n"),
  );
  repo.write(
    "scripts/rsi/gate.py",
    [
      "EVAL_BACKEND = '--backend ggml-hip'",
      "MAX_HOLDOUT_CANDIDATES = 2",
      "CUMULATIVE_ANCHOR_FLOOR = 0.85",
      "def gate():",
      "    return 'holdout_ledger.json'",
      "",
    ].join("\n"),
  );
  repo.write(
    "scripts/rsi/stats.py",
    ["MIN_POSITIVES = 10", "def underpowered(n):", "    return n < MIN_POSITIVES", ""].join("\n"),
  );
  repo.write(
    "scripts/rsi/calibration.py",
    [
      "GEN0_ANCHOR_BIAS = -0.5",
      "def promote_calibration_only(bias):",
      "    return max(GEN0_ANCHOR_BIAS - 0.75, min(GEN0_ANCHOR_BIAS + 0.75, bias))",
      "",
    ].join("\n"),
  );
  repo.write("scripts/rsi/train.py", ["def train():", "    return 'greedy_soup'", ""].join("\n"));
  repo.write(
    "scripts/rsi/memory.py",
    [
      "def record_attempt(problem_id, pre_predicted, post_fixed, missed, accepted):",
      "    return {'problem_id': problem_id, 'pre_predicted': pre_predicted, 'post_fixed': post_fixed, 'missed': missed, 'accepted': accepted}",
      "",
    ].join("\n"),
  );
  repo.write("scripts/rsi/test_rsi.py", "def test_ok():\n    assert True\n");
  repo.write("scripts/rsi/replay.py", "def replay():\n    return []\n");
  const manifest: RsiManifest = {
    schema: "marscode-rsi/v1",
    tier: 2,
    regime: "small-model",
    entrypoint: "scripts/rsi/runner.py",
    rsiDir: "scripts/rsi",
    layers: {
      l0_execution: {
        runnerModule: "scripts/rsi/runner.py",
        remoteModule: "scripts/rsi/remote.py",
        promoteModule: "scripts/rsi/promote.py",
        atomicPromote: true,
        timeoutHandling: true,
        contentHashing: true,
        pinnedBackend: "ggml-hip",
      },
      l1_data: {
        curationModule: "scripts/rsi/curate.py",
        prunerModule: "scripts/rsi/pruner.py",
        groupSplitKey: "session_id",
        dataAccumulation: true,
        judge: {
          module: "scripts/rsi/judge.py",
          crossFamily: true,
          pruneOnSkip: false,
          maxBacklog: 500,
          maxAgeDays: 7,
        },
      },
      l2_eval: {
        gateModule: "scripts/rsi/gate.py",
        statsModule: "scripts/rsi/stats.py",
        holdoutLedger: "holdout_ledger.json",
        maxHoldoutCandidates: 2,
        fixedAnchorSuites: ["anchor_v1"],
        statMethod: "bootstrap",
        minPositives: 10,
        cumulativeAnchorFloor: true,
        untunedFallback: true,
      },
      l3_router: {
        calibrationFastPath: "scripts/rsi/calibration.py",
        biasAnchorMode: "gen0-clamped",
        calibrationReplayMin: 200,
        sufficiencyGated: true,
      },
      l4_adaptation: {
        trainModule: "scripts/rsi/train.py",
        mergeStrategy: "greedy_soup",
        interferenceControl: "stratified_replay",
      },
      l5_memory: {
        memoryModule: "scripts/rsi/memory.py",
        attemptLedger: "sim_memory.json",
        recordsRejects: true,
        compactTopK: 8,
      },
      l6_search: {
        replayModule: "scripts/rsi/replay.py",
        singleExplorerDefault: true,
        continuousSweeps: true,
        failureTaxonomy: true,
      },
      l7_governance: {
        readOnlyLockedPaths: ["scripts/rsi/gate.py", "scripts/rsi/stats.py"],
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
    tests: ["scripts/rsi/test_rsi.py"],
  };
  repo.writeJson("rsi.json", manifest);
  repo.writeJson(
    "playbook.json",
    evidenceDeclaration({
      rsi: {
        file: "rsi.json",
        evidence: ".playbook/evidence/rsi.json",
        tier: 2,
        regime: "small-model",
      },
    }),
  );
  return { repo, manifest };
}

async function runCli(cwd: string, argv: ReadonlyArray<string>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runPlaybookCli(argv, {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    env: NO_BROKER_ENV,
    cwd,
  });
  return { code, out: out.join(""), err: err.join("") };
}

describe("RSI contract schema, detector, evaluator, and ratchet", () => {
  it("validates rsi.schema.json uses only supported schema keywords", () => {
    expect(() =>
      assertSupportedSchema(rsiSchemaJson as Readonly<Record<string, unknown>>),
    ).not.toThrow();
  });

  it("detects AI/ML/RSI repos without flagging plain web/CLI repos", () => {
    const plain = makeFixtureRepo("pb-plain-");
    plain.writeJson("package.json", { dependencies: { effect: "3.0.0", openai: "4.0.0" } });
    plain.write("src/index.ts", "export const ok = true;\n");
    plain.commit("plain");
    expect(detectAiWork(plain.root).hasAiWork).toBe(false);

    const ml = makeFixtureRepo("pb-ml-");
    ml.write("scripts/rsi/cycle.py", "pass\n");
    ml.commit("ml");
    expect(detectAiWork(ml.root).hasAiWork).toBe(true);

    const py = makeFixtureRepo("pb-py-");
    py.write("requirements.txt", "torch>=2.5\nnumpy>=1.26\n");
    py.commit("py");
    expect(detectAiWork(py.root).hasAiWork).toBe(true);
  });

  it("fails playbook check on AI repos missing or opting out of contracts.rsi, but keeps plain repos green", async () => {
    const plain = makeFixtureRepo("pb-plain-check-");
    plain.writeJson("playbook.json", evidenceDeclaration());
    plain.writeJson("fleet.json", starterShape("sample-repo"));
    const plainBase = plain.commit("plain");
    writeEvidence(plain, "size");
    writeEvidence(plain, "fleet");
    writeEvidence(plain, "tools");
    const plainReport = await runCheck({
      root: plain.root,
      repo: "sample-repo",
      bypasses: {},
      today: FIXED_TODAY,
      base: { sha: plainBase, name: "base", problem: null },
      env: NO_BROKER_ENV,
    });
    expect(plainReport.exitCode).toBe(0);

    const ai = makeFixtureRepo("pb-ai-check-");
    ai.writeJson("playbook.json", evidenceDeclaration({ rsi: { none: "not applicable" } }));
    ai.write("scripts/rsi/cycle.py", "pass\n");
    ai.commit("base");
    const aiReport = await runCheck({
      root: ai.root,
      repo: "sample-repo",
      bypasses: {},
      today: FIXED_TODAY,
      env: NO_BROKER_ENV,
    });
    expect(aiReport.exitCode).toBe(1);
    expect(aiReport.results.find((r) => r.check === "rsi")?.summary).toContain("cannot opt out");
  });

  it("passes valid Tier-2 RSI repo and catches unwrapped timeout, mtime, dead knobs, and queue unlink", async () => {
    const { repo } = writeValidTier2RsiRepo();
    const base = repo.commit("valid rsi");
    writeEvidence(repo, "size");
    writeEvidence(repo, "fleet");
    writeEvidence(repo, "tools");
    writeEvidence(repo, "rsi", {
      measurements: {
        tier: 2,
        regime: "small-model",
        layersVerified: ["L0", "L1", "L2", "L3", "L4", "L5", "L6", "L7"],
        antiPlaybookClean: true,
        moduleCount: 12,
        testsPassed: 1,
      },
    });
    const ok = await runCli(repo.root, ["rsi-check", "--evidence"]);
    expect(ok.out).toContain("RSI CHECK: PASS");
    expect(ok.code).toBe(0);

    const checkOk = await runCheck({
      root: repo.root,
      repo: "sample-repo",
      contracts: ["rsi"],
      bypasses: {},
      today: FIXED_TODAY,
      base: { sha: base, name: "base", problem: null },
      env: NO_BROKER_ENV,
    });
    expect(checkOk.exitCode).toBe(0);

    repo.write(
      "scripts/rsi/runner.py",
      "import subprocess\nsubprocess.run(['true'], timeout=10)\n",
    );
    repo.write("scripts/rsi/stats.py", "def fp(p):\n    return p.stat().st_mtime_ns\n");
    repo.write("scripts/rsi/train.py", "anchor_l2 = 0.0\nuse_anchor_teacher = False\n");
    repo.write("scripts/rsi/pruner.py", "def p(x):\n    (x / 'unjudged_queue.json').unlink()\n");
    const loaded = loadRsiManifest(repo.root);
    expect(loaded.data).not.toBeNull();
    const ev = evaluateRsiManifest(repo.root, loaded.data!);
    expect(ev.antiPlaybookClean).toBe(false);
    expect(ev.errors.some((e) => e.message.includes("TimeoutExpired"))).toBe(true);
    expect(ev.errors.some((e) => e.message.includes("mtime"))).toBe(true);
    expect(ev.errors.some((e) => e.message.includes("anchor_l2"))).toBe(true);
    expect(ev.errors.some((e) => e.message.includes("unjudged_queue.json"))).toBe(true);
  });

  it("ratchets rsi.json against lowering tier, raising maxHoldoutCandidates, or weakening antiPlaybook", () => {
    const { manifest } = writeValidTier2RsiRepo();
    const weakened: RsiManifest = {
      ...manifest,
      tier: 1,
      layers: {
        ...manifest.layers,
        l2_eval: { ...manifest.layers.l2_eval, maxHoldoutCandidates: 4, fixedAnchorSuites: [] },
      },
      antiPlaybook: { ...manifest.antiPlaybook, noDeadRegularizers: false },
    };
    const baseDecl = { contracts: { rsi: { file: "rsi.json", tier: 2 } } };
    const headDecl = { contracts: { rsi: { file: "rsi.json", tier: 1 } } };
    const res = declarationRatchet(
      headDecl,
      baseDecl,
      () => JSON.stringify(weakened),
      () => JSON.stringify(manifest),
    );
    expect(res.problems.some((p) => p.includes("tier lowered"))).toBe(true);
    expect(res.problems.some((p) => p.includes("maxHoldoutCandidates raised"))).toBe(true);
    expect(res.problems.some((p) => p.includes("fixedAnchorSuites dropped"))).toBe(true);
    expect(res.problems.some((p) => p.includes("noDeadRegularizers weakened"))).toBe(true);
  });

  it("scaffolds rsi.json via playbook rsi-init that intentionally fails rsi-check until wired", async () => {
    const repo = makeFixtureRepo("pb-rsi-init-");
    repo.writeJson("playbook.json", evidenceDeclaration());
    repo.commit("init");
    const initRes = await runCli(repo.root, ["rsi-init", "--tier", "2", "--regime", "small-model"]);
    expect(initRes.code).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(repo.root, "rsi.json"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(repo.root, "scripts/playbook/rsi_evidence.py"))).toBe(
      true,
    );
    const checkRes = await runCli(repo.root, ["rsi-check"]);
    expect(checkRes.code).toBe(1);
    expect(checkRes.out).toContain("placeholder");
  });

  it("blocks dangling symlink writes (H1), rsiDir bypass (H2), expanded ratchet gaps (M3), strict timeout except (M4), tier mismatch (M5), symlinked parent reads (L2), and accepts lowercase todo names (L3)", async () => {
    const escapedTarget = NodePath.join(
      NodePath.dirname(makeFixtureRepo("pb-esc-").root),
      "escaped.json",
    );
    const symRepo = makeFixtureRepo("pb-sym-");
    NodeFS.symlinkSync(escapedTarget, NodePath.join(symRepo.root, "rsi.json"));
    const initSym = await runCli(symRepo.root, ["rsi-init"]);
    expect(initSym.code).toBe(1);
    expect(initSym.err).toContain("refusing to overwrite symlink");
    expect(NodeFS.existsSync(escapedTarget)).toBe(false);

    const { repo, manifest } = writeValidTier2RsiRepo();
    repo.write(
      "scripts/rsi/todo_queue.py",
      "import subprocess\ndef q():\n    try:\n        subprocess.run(['true'], timeout=5)\n    except ValueError:\n        pass\n    return []\n",
    );
    const badManifest: RsiManifest = {
      ...manifest,
      rsiDir: "docs",
      entrypoint: "scripts/rsi/todo_queue.py",
      layers: {
        ...manifest.layers,
        l0_execution: {
          ...manifest.layers.l0_execution,
          runnerModule: "scripts/rsi/todo_queue.py",
        },
      },
    };
    repo.writeJson("rsi.json", badManifest);
    repo.write("docs/readme.txt", "unrelated\n");
    repo.write("scripts/rsi/train.py", "anchor_l2 = 0.0\n");
    repo.commit("bad rsi");
    const loadedBad = loadRsiManifest(repo.root);
    expect(loadedBad.errors).toEqual([]);
    const evBad = evaluateRsiManifest(repo.root, loadedBad.data!);
    expect(evBad.errors.some((e) => e.message.includes("outside declared rsiDir"))).toBe(true);
    expect(evBad.errors.some((e) => e.message.includes("anchor_l2"))).toBe(true);
    expect(evBad.errors.some((e) => e.message.includes("TimeoutExpired"))).toBe(true);

    const mismatchRepo = writeValidTier2RsiRepo().repo;
    mismatchRepo.writeJson(
      "playbook.json",
      evidenceDeclaration({
        rsi: {
          file: "rsi.json",
          evidence: ".playbook/evidence/rsi.json",
          tier: 3,
          regime: "small-model",
        },
      }),
    );
    mismatchRepo.commit("mismatch");
    const mismatch = await runCli(mismatchRepo.root, ["rsi-check"]);
    expect(mismatch.code).toBe(1);
    expect(mismatch.out).toContain("does not match");

    const poetryRepo = makeFixtureRepo("pb-poetry-");
    poetryRepo.write("pyproject.toml", '[tool.poetry.dependencies]\ntorch = "^2.5"\n');
    poetryRepo.write("foo/fixtures/model.pt", "bin");
    poetryRepo.commit("poetry");
    const poetryDet = detectAiWork(poetryRepo.root);
    expect(poetryDet.hasAiWork).toBe(true);
    expect(poetryDet.signals.some((s) => s.file === "pyproject.toml")).toBe(true);
    expect(poetryDet.signals.some((s) => s.file === "foo/fixtures/model.pt")).toBe(true);

    const ratWeak: RsiManifest = {
      ...manifest,
      rsiDir: "other",
      entrypoint: "other/run.py",
      tests: [],
      layers: {
        ...manifest.layers,
        l0_execution: { ...manifest.layers.l0_execution, pinnedBackend: undefined },
        l1_data: { ...manifest.layers.l1_data, judge: undefined },
        l2_eval: { ...manifest.layers.l2_eval, minPositives: 2 },
        l7_governance: { readOnlyLockedPaths: ["scripts/rsi/gate.py"], editableMetaPaths: [] },
      },
    };
    const ratRes = declarationRatchet(
      { contracts: { rsi: { file: "rsi.json", tier: 2 } } },
      { contracts: { rsi: { file: "rsi.json", tier: 2 } } },
      () => JSON.stringify(ratWeak),
      () => JSON.stringify(manifest),
    );
    expect(ratRes.problems.some((p) => p.includes("rsiDir changed"))).toBe(true);
    expect(ratRes.problems.some((p) => p.includes("judge removed"))).toBe(true);
    expect(ratRes.problems.some((p) => p.includes("minPositives lowered"))).toBe(true);
    expect(ratRes.problems.some((p) => p.includes("pinnedBackend removed"))).toBe(true);
    expect(ratRes.problems.some((p) => p.includes("readOnlyLockedPaths dropped"))).toBe(true);
    expect(ratRes.problems.some((p) => p.includes("tests dropped"))).toBe(true);

    const lowerTier = await runCli(mismatchRepo.root, ["rsi-check", "--tier", "1"]);
    expect(lowerTier.code).toBe(2);

    const symParent = writeValidTier2RsiRepo().repo;
    const outside = makeFixtureRepo("pb-outside-");
    outside.write("runner.py", "def ok(): pass\n");
    NodeFS.rmSync(NodePath.join(symParent.root, "scripts/rsi"), { recursive: true, force: true });
    NodeFS.symlinkSync(outside.root, NodePath.join(symParent.root, "scripts/rsi"));
    const evSym = evaluateRsiManifest(symParent.root, manifest);
    expect(
      evSym.errors.some((e) => e.message.includes("not a regular file inside the repository")),
    ).toBe(true);
  });

  it("rejects file-as-rsiDir, scans nested subdirs, and fails >1 MiB files", () => {
    const { repo, manifest } = writeValidTier2RsiRepo();
    repo.write("scripts/rsi/nested/evil.py", "ewc_lambda = 0.0\n");
    const bigLine = `${"x".repeat(1200)}\n`;
    repo.write("scripts/rsi/huge.py", bigLine.repeat(950));
    repo.writeJson("rsi.json", manifest);
    repo.commit("nested and huge");
    const ev = evaluateRsiManifest(repo.root, manifest);
    expect(
      ev.errors.some(
        (e) => e.file === "scripts/rsi/nested/evil.py" && e.message.includes("ewc_lambda"),
      ),
    ).toBe(true);
    expect(
      ev.errors.some((e) => e.file === "scripts/rsi/huge.py" && e.message.includes("1 MiB")),
    ).toBe(true);

    const fileAsDir: RsiManifest = { ...manifest, rsiDir: "scripts/rsi/runner.py" };
    const evFileDir = evaluateRsiManifest(repo.root, fileAsDir);
    expect(evFileDir.errors.some((e) => e.message.includes("real directory"))).toBe(true);
  });

  it("upgrades contracts.rsi.none on playbook rsi-init without --force and honors PLAYBOOK_EVIDENCE_DIR/JOB in the generated emitter", async () => {
    const repo = makeFixtureRepo("pb-rsi-upgrade-");
    repo.commit("empty");
    const pbInit = await runCli(repo.root, ["init"]);
    expect(pbInit.code).toBe(0);
    const beforeDecl = JSON.parse(
      NodeFS.readFileSync(NodePath.join(repo.root, "playbook.json"), "utf8"),
    ) as { contracts: { rsi: Record<string, unknown> } };
    expect("none" in beforeDecl.contracts.rsi).toBe(true);

    const rsiInit2 = await runCli(repo.root, [
      "rsi-init",
      "--tier",
      "2",
      "--regime",
      "small-model",
    ]);
    expect(rsiInit2.code).toBe(0);
    const afterDecl = JSON.parse(
      NodeFS.readFileSync(NodePath.join(repo.root, "playbook.json"), "utf8"),
    ) as { contracts: { rsi: Record<string, unknown> } };
    expect(afterDecl.contracts.rsi).toEqual({
      file: "rsi.json",
      evidence: ".playbook/evidence/rsi.json",
      tier: 2,
      regime: "small-model",
    });

    const rsiInit3 = await runCli(repo.root, ["rsi-init", "--tier", "3"]);
    expect(rsiInit3.code).toBe(0);
    const keptDecl = JSON.parse(
      NodeFS.readFileSync(NodePath.join(repo.root, "playbook.json"), "utf8"),
    ) as { contracts: { rsi: Record<string, unknown> } };
    expect(keptDecl.contracts.rsi.tier).toBe(2);

    repo.commit("scaffolded rsi");
    const headTree = resolveTree(repo.root, "HEAD");
    expect(headTree).not.toBeNull();
    const extDir = NodeFS.mkdtempSync(NodePath.join(NodePath.dirname(repo.root), "pb-rsi-ev-"));
    try {
      NodeChildProcess.spawnSync(
        "python3",
        [NodePath.join(repo.root, "scripts/playbook/rsi_evidence.py")],
        {
          cwd: repo.root,
          env: {
            ...process.env,
            PLAYBOOK_EVIDENCE_DIR: extDir,
            PLAYBOOK_EVIDENCE_JOB: "job-4131-test",
          },
          encoding: "utf8",
        },
      );
      const extReceiptPath = NodePath.join(extDir, "rsi.json");
      expect(NodeFS.existsSync(extReceiptPath)).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(repo.root, ".playbook/evidence/rsi.json"))).toBe(
        false,
      );
      const receipt = JSON.parse(NodeFS.readFileSync(extReceiptPath, "utf8")) as Record<
        string,
        unknown
      >;
      expect(receipt.schema).toBe("playbook-evidence/v1");
      expect(receipt.section).toBe("rsi");
      expect(receipt.jobId).toBe("job-4131-test");
      expect(receipt.tree).toBe(headTree);
    } finally {
      NodeFS.rmSync(extDir, { recursive: true, force: true });
    }
  });

  it("allows 30+ focused <=500 LOC Tier-2 modules without warnings, bounds listRsiModules discovery, and prioritizes non-package.json manifests", () => {
    const { repo, manifest } = writeValidTier2RsiRepo();
    for (let i = 0; i < 20; i++) {
      repo.write(
        `scripts/rsi/seam_${String(i).padStart(2, "0")}.py`,
        `def fn_${i}():\n    return ${i}\n`,
      );
    }
    repo.commit("32 modules");
    const evMany = evaluateRsiManifest(repo.root, manifest);
    expect(evMany.moduleCount).toBe(32);
    expect(evMany.errors).toEqual([]);
    expect(evMany.warnings).toEqual([]);
    expect(evMany.antiPlaybookClean).toBe(true);

    const bounded = listRsiModules(repo.root, manifest, 15);
    expect(bounded.truncated).toBe(true);
    expect(bounded.modules.length).toBe(16);

    const { repo: capRepo, manifest: capManifest } = writeValidTier2RsiRepo();
    for (let i = 0; i < 201; i++) {
      capRepo.write(
        `scripts/rsi/m_${String(i).padStart(3, "0")}.py`,
        `def m_${i}():\n    return ${i}\n`,
      );
    }
    capRepo.write("scripts/rsi/z_evil.py", "ewc_lambda = 0.0\n");
    const evCap = evaluateRsiManifest(capRepo.root, capManifest);
    expect(evCap.antiPlaybookClean).toBe(false);
    expect(evCap.layersVerified).toEqual([]);
    expect(evCap.errors.some((e) => e.message.includes("exceeded 200-module safety ceiling"))).toBe(
      true,
    );
    expect(evCap.errors.some((e) => e.message.includes("ewc_lambda"))).toBe(false);

    const manyPkgRepo = makeFixtureRepo("pb-rsi-manypkg-");
    for (let i = 0; i < 75; i++) {
      manyPkgRepo.writeJson(`packages/pkg-${String(i).padStart(2, "0")}/package.json`, {
        name: `pkg-${i}`,
      });
    }
    manyPkgRepo.write("pyproject.toml", '[project]\ndependencies = ["torch>=2.5"]\n');
    manyPkgRepo.commit("many packages");
    const det = detectAiWork(manyPkgRepo.root);
    expect(det.hasAiWork).toBe(true);
    expect(det.signals.some((s) => s.file === "pyproject.toml")).toBe(true);
  });

  it("recognizes called marscode_rsi atomic IO helpers in L0 atomicPromote without allowing fakes or comments", () => {
    const positiveCases = [
      [
        "from marscode_rsi.locks_and_io import (",
        "    # see (docs) for details",
        "    atomic_copy_file,",
        "    atomic_symlink as swap_link,",
        ")",
        "def promote(src, dst):",
        "    atomic_copy_file(src, dst)",
        "    swap_link(src, dst)",
        "    # rollback on smoke failure",
        "",
      ].join("\n"),
      "from marscode_rsi import atomic_write_json\ndef promote(p, d):\n    atomic_write_json(p, d)\n    return 'rollback'\n",
      "from marscode_rsi.calibration import atomic_swap_with_rollback\ndef promote(**kw):\n    return atomic_swap_with_rollback(**kw)\n",
    ];
    for (const code of positiveCases) {
      const { repo, manifest } = writeValidTier2RsiRepo();
      repo.write("scripts/rsi/promote.py", code);
      const ev = evaluateRsiManifest(repo.root, manifest);
      expect(ev.errors, code).toEqual([]);
      expect(ev.layersVerified).toContain("L0");
    }

    const negativeCases = [
      "from marscode_rsi.locks_and_io import atomic_symlink\ndef promote():\n    return 'rollback'\n",
      "from marscode_rsi.locks_and_io import atomic_symlink\ndef promote(a, b):\n    # atomic_symlink(a, b)\n    return 'rollback'\n",
      "from marscode_rsi.locks_and_io import atomic_symlink\ndef promote():\n    return 'atomic_symlink(a, b) rollback'\n",
      "from marscode_rsi.locks_and_io import atomic_symlink\ndef promote(self, a, b):\n    self.atomic_symlink(a, b)\n    return 'rollback'\n",
      "from marscode_rsi.locks_and_io import atomic_symlink\ndef atomic_symlink(a, b):\n    pass\ndef promote(a, b):\n    atomic_symlink(a, b)\n    return 'rollback'\n",
      "def atomic_symlink(a, b):\n    pass\ndef promote(a, b):\n    atomic_symlink(a, b)\n    return 'rollback'\n",
    ];
    for (const code of negativeCases) {
      const { repo, manifest } = writeValidTier2RsiRepo();
      repo.write("scripts/rsi/promote.py", code);
      const ev = evaluateRsiManifest(repo.root, manifest);
      expect(
        ev.errors.some((e) => e.message.includes("no atomic rename/os.replace call was found")),
        code,
      ).toBe(true);
    }
  });
});
