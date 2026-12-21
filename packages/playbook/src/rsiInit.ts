// oxlint-disable effecttsgo/node-builtin-import -- Scaffolds rsi.json, contracts.rsi, and RSI evidence emitter starter safely inside repo root.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import type { CliIo } from "./cli.ts";
import { DECLARATION, optedOut, renderDeclaration } from "./declaration.ts";
import { EXIT_FAIL, EXIT_USAGE } from "./result.ts";
import { RSI_MANIFEST, RSI_SCHEMA, type RsiRegime, type RsiTier } from "./rsiSchema.ts";
import { isRecord, parseStrictJson } from "./strictJson.ts";

export interface ScaffoldRsiOptions {
  readonly tier: RsiTier;
  readonly regime: RsiRegime;
  readonly dryRun?: boolean | undefined;
  readonly force?: boolean | undefined;
}

export interface ScaffoldRsiResult {
  readonly wroteManifest: boolean;
  readonly patchedPlaybook: boolean;
  readonly wroteEmitter: boolean;
  readonly messages: ReadonlyArray<string>;
}

function assertSafeRepoParent(realRoot: string, rel: string, createMissing: boolean): string {
  const parts = rel.split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "." || p === "..")) {
    throw new Error(`refusing unsafe path '${rel}'`);
  }
  let current = realRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    current = NodePath.join(current, parts[i]!);
    let st: NodeFS.Stats | null = null;
    try {
      st = NodeFS.lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (st === null) {
      if (!createMissing) return current;
      NodeFS.mkdirSync(current, { mode: 0o755 });
    } else {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`refusing to traverse non-directory or symlink '${current}'`);
      }
    }
  }
  const realParent = NodeFS.realpathSync(current);
  if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${NodePath.sep}`)) {
    throw new Error(`refusing path outside repository root: '${rel}'`);
  }
  return realParent;
}

function safeWriteRepoFile(
  root: string,
  rel: string,
  content: string,
  mode: number,
  force: boolean,
): "wrote" | "skip" {
  const realRoot = NodeFS.realpathSync(root);
  const parent = assertSafeRepoParent(realRoot, rel, true);
  const target = NodePath.join(parent, NodePath.posix.basename(rel));
  let st: NodeFS.Stats | null = null;
  try {
    st = NodeFS.lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (st !== null) {
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`refusing to overwrite symlink or non-regular file '${rel}'`);
    }
    if (!force) return "skip";
  }
  const flags =
    NodeFS.constants.O_WRONLY |
    NodeFS.constants.O_CREAT |
    NodeFS.constants.O_NOFOLLOW |
    (force ? NodeFS.constants.O_TRUNC : NodeFS.constants.O_EXCL);
  const fd = NodeFS.openSync(target, flags, mode);
  try {
    const fstat = NodeFS.fstatSync(fd);
    if (!fstat.isFile()) throw new Error(`refusing to write non-regular file '${rel}'`);
    NodeFS.writeFileSync(fd, content, "utf8");
    NodeFS.fchmodSync(fd, mode);
  } finally {
    NodeFS.closeSync(fd);
  }
  return "wrote";
}

function safeReadRepoFile(root: string, rel: string): string | null {
  const realRoot = NodeFS.realpathSync(root);
  const parts = rel.split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "." || p === "..")) return null;
  const full = NodePath.join(realRoot, ...parts);
  const st = NodeFS.lstatSync(full);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`refusing to read symlink or non-regular file '${rel}'`);
  }
  const realTarget = NodeFS.realpathSync(full);
  if (!realTarget.startsWith(`${realRoot}${NodePath.sep}`)) {
    throw new Error(`refusing path outside repository root: '${rel}'`);
  }
  return NodeFS.readFileSync(realTarget, "utf8");
}

function starterRsiManifest(tier: RsiTier, regime: RsiRegime): Record<string, unknown> {
  const baseLayers: Record<string, unknown> = {
    l0_execution: {
      runnerModule: "scripts/rsi/TODO_runner.py",
      atomicPromote: true,
      timeoutHandling: true,
      contentHashing: true,
      pinnedBackend: "TODO_pinned_backend",
    },
    l1_data: {
      curationModule: "scripts/rsi/TODO_curate.py",
      groupSplitKey: "session_id",
      dataAccumulation: true,
    },
    l2_eval: {
      gateModule: "scripts/rsi/TODO_gate.py",
      statsModule: "scripts/rsi/TODO_stats.py",
      holdoutLedger: "holdout_ledger.json",
      maxHoldoutCandidates: 2,
      fixedAnchorSuites: ["TODO_anchor_suite"],
      statMethod: "bootstrap",
      minPositives: 10,
      cumulativeAnchorFloor: tier >= 2,
      untunedFallback: true,
    },
    l5_memory: {
      memoryModule: "scripts/rsi/TODO_memory.py",
      attemptLedger: "sim_memory.json",
      recordsRejects: true,
      compactTopK: 8,
    },
  };
  if (tier >= 2) {
    baseLayers.l3_router = {
      calibrationFastPath: "scripts/rsi/TODO_calibration.py",
      biasAnchorMode: "gen0-clamped",
      calibrationReplayMin: 200,
      sufficiencyGated: true,
    };
    baseLayers.l4_adaptation = {
      trainModule: "scripts/rsi/TODO_train.py",
      mergeStrategy: "greedy_soup",
      interferenceControl: "stratified_replay",
    };
    baseLayers.l6_search = {
      singleExplorerDefault: true,
      continuousSweeps: true,
      failureTaxonomy: true,
    };
    baseLayers.l7_governance = {
      readOnlyLockedPaths: ["scripts/rsi/TODO_gate.py", "scripts/rsi/TODO_stats.py"],
      editableMetaPaths: tier === 3 ? ["scripts/rsi/TODO_policy.py"] : [],
    };
  }
  return {
    schema: RSI_SCHEMA,
    tier,
    regime,
    entrypoint: "scripts/rsi/TODO_runner.py",
    rsiDir: "scripts/rsi",
    layers: baseLayers,
    antiPlaybook: {
      noDeadRegularizers: true,
      noUnboundedBiasRatchet: true,
      noMtimeOrSizeHash: true,
      noSameFamilyJudge: true,
      noSyntheticReplacement: true,
      noCoarseBitmaskGrid: true,
    },
    tests: ["scripts/rsi/TODO_test_rsi.py"],
  };
}

const RSI_EMITTER_TEMPLATE = `#!/usr/bin/env python3
"""Playbook-evidence/v1 emitter for .playbook/evidence/rsi.json."""
from __future__ import annotations

import json
import os
import re
import secrets
import subprocess
import sys
import time
from pathlib import Path

_RAN_RE = re.compile(r"\\bRan\\s+(\\d+)\\s+tests?\\b")
_SKIP_RE = re.compile(r"\\bskipped=(\\d+)\\b")


def _resolve_manifest(root: Path) -> Path:
    pb_path = root / "playbook.json"
    if pb_path.is_file():
        try:
            pb = json.loads(pb_path.read_text(encoding="utf-8"))
            rsi_cfg = (pb.get("contracts") or {}).get("rsi") if isinstance(pb, dict) else None
            if isinstance(rsi_cfg, dict) and isinstance(rsi_cfg.get("file"), str) and rsi_cfg["file"].strip():
                return root / rsi_cfg["file"].strip()
        except (OSError, ValueError):
            pass
    return root / "rsi.json"


def _run_test_file(root: Path, rel: str) -> tuple[dict[str, object], int]:
    t0 = time.monotonic()
    cmd = [sys.executable, "-m", "unittest", "-v", rel]
    try:
        proc = subprocess.run(cmd, cwd=str(root), capture_output=True, text=True, timeout=120, check=False)
    except subprocess.TimeoutExpired:
        dur_ms = max(1, round((time.monotonic() - t0) * 1000))
        return {"name": f"test:{rel}", "status": "fail", "durationMs": dur_ms, "detail": "timed out after 120s"}, 0
    except OSError as exc:
        dur_ms = max(1, round((time.monotonic() - t0) * 1000))
        return {"name": f"test:{rel}", "status": "fail", "durationMs": dur_ms, "detail": str(exc)[:240]}, 0
    dur_ms = max(1, round((time.monotonic() - t0) * 1000))
    output = f"{proc.stdout}\\n{proc.stderr}"
    if proc.returncode != 0:
        detail = (
            "no tests discovered (unittest exit 5)"
            if proc.returncode == 5
            else ((proc.stderr or proc.stdout).strip().splitlines() or [f"exit {proc.returncode}"])[-1][:240]
        )
        return {"name": f"test:{rel}", "status": "fail", "durationMs": dur_ms, "detail": detail}, 0
    ran_m = _RAN_RE.search(output)
    skip_m = _SKIP_RE.search(output)
    executed = max(0, (int(ran_m.group(1)) if ran_m else 0) - (int(skip_m.group(1)) if skip_m else 0))
    if executed < 1:
        return {"name": f"test:{rel}", "status": "fail", "durationMs": dur_ms, "detail": "0 executed tests"}, 0
    return {"name": f"test:{rel}", "status": "pass", "durationMs": dur_ms}, executed


def main() -> int:
    root = Path(__file__).resolve().parents[2]
    rsi_lib = Path.home() / ".local" / "lib" / "marscode-rsi"
    if rsi_lib.is_dir() and str(rsi_lib) not in sys.path:
        sys.path.insert(0, str(rsi_lib))
    try:
        from marscode_rsi.auditor import run_rsi_evidence_cli
    except ImportError:
        pass
    else:
        return run_rsi_evidence_cli(root)

    manifest = json.loads(_resolve_manifest(root).read_text(encoding="utf-8"))
    t0 = time.monotonic()
    rsi_check_unproven = False
    check_detail: str | None = None
    try:
        proc = subprocess.run(
            ["playbook", "-C", str(root), "rsi-check", "--json"],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        rc, stdout = proc.returncode, proc.stdout
    except subprocess.TimeoutExpired:
        rc, stdout, check_detail = 1, "", "playbook rsi-check timed out after 120s"
    except FileNotFoundError:
        rsi_check_unproven = True
        rc, stdout, check_detail = 1, "", "playbook CLI not found on PATH"
    check_ms = max(1, round((time.monotonic() - t0) * 1000))
    try:
        payload = json.loads(stdout) if stdout.strip() else {}
    except json.JSONDecodeError:
        payload = {}
    evaluation = payload.get("evaluation") if isinstance(payload.get("evaluation"), dict) else {}
    check_ok = (not rsi_check_unproven) and rc == 0 and bool(payload.get("ok")) and bool(evaluation)
    check_item: dict[str, object] = {
        "name": "rsi-check",
        "status": "unproven" if rsi_check_unproven else ("pass" if check_ok else "fail"),
        "durationMs": check_ms,
    }
    if check_detail:
        check_item["detail"] = check_detail
    checks: list[dict[str, object]] = [check_item]
    tests_passed = 0
    for rel in manifest.get("tests") or []:
        if not (root / rel).is_file():
            checks.append({"name": f"test:{rel}", "status": "fail", "durationMs": 1, "detail": "test file missing"})
            continue
        item, executed = _run_test_file(root, str(rel))
        checks.append(item)
        tests_passed += executed
    tree = subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD^{tree}"], text=True).strip()
    total_ms = sum(int(c["durationMs"]) for c in checks)
    has_fail = any(c["status"] == "fail" for c in checks)
    all_pass = check_ok and (not has_fail) and tests_passed >= 1
    status = "fail" if has_fail else ("unproven" if rsi_check_unproven else ("pass" if all_pass else "fail"))
    env_dir = os.environ.get("PLAYBOOK_EVIDENCE_DIR", "").strip()
    out_dir = Path(env_dir) if env_dir else root / ".playbook" / "evidence"
    out_dir.mkdir(parents=True, exist_ok=True)
    receipt: dict[str, object] = {
        "schema": "playbook-evidence/v1",
        "section": "rsi",
        "status": status,
        "tree": tree,
        "durationMs": max(1, total_ms),
        "checks": checks,
        "measurements": {
            "tier": int(evaluation.get("tier", manifest["tier"])),
            "regime": str(evaluation.get("regime", manifest["regime"])),
            "layersVerified": list(evaluation.get("layersVerified") or []),
            "antiPlaybookClean": bool(evaluation.get("antiPlaybookClean", False)) and all_pass,
            "moduleCount": int(evaluation.get("moduleCount", 0)),
            "testsPassed": tests_passed,
        },
    }
    job_id = os.environ.get("PLAYBOOK_EVIDENCE_JOB", "").strip()
    if job_id:
        receipt["jobId"] = job_id
    target = out_dir / "rsi.json"
    tmp = out_dir / f".rsi.json.tmp.{os.getpid()}.{secrets.token_hex(4)}"
    tmp.write_text(json.dumps(receipt, indent=2) + "\\n", encoding="utf-8")
    os.replace(tmp, target)
    return 0 if status == "pass" else 1


if __name__ == "__main__":
    sys.exit(main())
`;

/** Scaffold `rsi.json`, patch `playbook.json` `contracts.rsi`, and create `scripts/playbook/rsi_evidence.py`. */
export function scaffoldRsi(root: string, options: ScaffoldRsiOptions): ScaffoldRsiResult {
  const messages: string[] = [];
  const dryRun = options.dryRun === true;
  const force = options.force === true;
  let wroteManifest = false;
  let patchedPlaybook = false;
  let wroteEmitter = false;

  const manifestText = `${JSON.stringify(starterRsiManifest(options.tier, options.regime), null, 2)}\n`;
  if (dryRun) {
    messages.push(`=== would write ${RSI_MANIFEST} ===\n${manifestText}`);
  } else {
    const res = safeWriteRepoFile(root, RSI_MANIFEST, manifestText, 0o644, force);
    if (res === "wrote") {
      wroteManifest = true;
      messages.push(`wrote ${RSI_MANIFEST} (contains TODO markers until wired to real modules)`);
    } else {
      messages.push(`skip  ${RSI_MANIFEST}: exists (use --force to overwrite)`);
    }
  }

  const pbPath = NodePath.join(root, DECLARATION);
  let pbExists = false;
  try {
    pbExists = NodeFS.lstatSync(pbPath) !== null;
  } catch {
    pbExists = false;
  }
  if (!pbExists) {
    messages.push(
      `info  ${DECLARATION} missing: run 'playbook init' first, then re-run 'playbook rsi-init'`,
    );
  } else {
    try {
      const rawPb = safeReadRepoFile(root, DECLARATION);
      const parsed = rawPb !== null ? parseStrictJson(rawPb) : null;
      if (isRecord(parsed) && isRecord(parsed.contracts)) {
        const currentRsi = parsed.contracts.rsi;
        if (currentRsi === undefined || optedOut(currentRsi) || force) {
          const next = {
            ...parsed,
            contracts: {
              ...parsed.contracts,
              rsi: {
                file: RSI_MANIFEST,
                evidence: ".playbook/evidence/rsi.json",
                tier: options.tier,
                regime: options.regime,
              },
            },
          };
          const rendered = renderDeclaration(next);
          if (dryRun) {
            messages.push(`=== would patch ${DECLARATION} contracts.rsi ===`);
          } else {
            safeWriteRepoFile(root, DECLARATION, rendered, 0o644, true);
            patchedPlaybook = true;
            messages.push(`wrote contracts.rsi into ${DECLARATION}`);
          }
        } else {
          messages.push(`skip  ${DECLARATION} contracts.rsi: already declared`);
        }
      }
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      if (why.startsWith("refusing")) throw err;
      messages.push(`warn  ${DECLARATION} could not be parsed; add contracts.rsi manually`);
    }
  }

  const emitterRel = "scripts/playbook/rsi_evidence.py";
  if (dryRun) {
    messages.push(`=== would write ${emitterRel} ===`);
  } else {
    const res = safeWriteRepoFile(root, emitterRel, RSI_EMITTER_TEMPLATE, 0o755, force);
    if (res === "wrote") {
      wroteEmitter = true;
      messages.push(`wrote ${emitterRel}`);
    } else {
      messages.push(`skip  ${emitterRel}: exists (use --force to overwrite)`);
    }
  }
  return { wroteManifest, patchedPlaybook, wroteEmitter, messages };
}

export function cmdRsiInit(root: string, args: ReadonlyArray<string>, io: CliIo): number {
  const { values } = NodeUtil.parseArgs({
    args: [...args],
    options: {
      tier: { type: "string" },
      regime: { type: "string" },
      "dry-run": { type: "boolean" },
      force: { type: "boolean" },
    },
  });
  const tierRaw = values.tier ?? "2";
  if (tierRaw !== "1" && tierRaw !== "2" && tierRaw !== "3") {
    io.err(`playbook rsi-init: --tier must be 1, 2, or 3 (got '${tierRaw}')\n`);
    return EXIT_USAGE;
  }
  const regimeRaw = values.regime ?? "small-model";
  if (regimeRaw !== "small-model" && regimeRaw !== "llm-post-train" && regimeRaw !== "harness") {
    io.err(
      `playbook rsi-init: --regime must be small-model, llm-post-train, or harness (got '${regimeRaw}')\n`,
    );
    return EXIT_USAGE;
  }
  try {
    const res = scaffoldRsi(root, {
      tier: Number(tierRaw) as RsiTier,
      regime: regimeRaw,
      dryRun: values["dry-run"] === true,
      force: values.force === true,
    });
    for (const msg of res.messages) io.out(`${msg}\n`);
    io.out(
      "next: replace TODO entries in rsi.json with real modules and tests, then run 'playbook rsi-check'\n",
    );
    return 0;
  } catch (cause) {
    io.err(`playbook rsi-init: ${cause instanceof Error ? cause.message : String(cause)}\n`);
    return EXIT_FAIL;
  }
}
