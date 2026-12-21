// oxlint-disable effecttsgo/node-builtin-import -- Deterministic static evaluator auditing L0-L7 RSI invariants across repo source files.
import * as NodePath from "node:path";

import {
  checkModuleSizes,
  findUnwrappedPythonTimeouts,
  lineNumberOf,
  listRsiModules,
  MAX_SCAN_MODULES,
  MAX_WALK_ENTRIES,
  readRepoFile,
  scanAntiPlaybookKnobs,
  sizeExceptions,
  validateReferencedFiles,
  validateRsiDir,
} from "./rsiPythonScan.ts";
import { requiredLayersForTier, type RsiManifest } from "./rsiSchema.ts";

export interface RsiFinding {
  readonly layer: string;
  readonly severity: "fail" | "warn";
  readonly file: string | null;
  readonly line: number | null;
  readonly message: string;
  readonly fix: string;
}

export interface RsiEvaluation {
  readonly tier: number;
  readonly regime: string;
  readonly moduleCount: number;
  readonly layersVerified: ReadonlyArray<string>;
  readonly antiPlaybookClean: boolean;
  readonly findings: ReadonlyArray<RsiFinding>;
  readonly errors: ReadonlyArray<RsiFinding>;
  readonly warnings: ReadonlyArray<RsiFinding>;
}

const SIM_REQUIRED_KEYS = [
  "problem_id",
  "pre_predicted",
  "post_fixed",
  "missed",
  "accepted",
] as const;

const MARSCODE_ATOMIC_HELPERS = new Set([
  "atomic_copy_file",
  "atomic_symlink",
  "atomic_write_text",
  "atomic_write_bytes",
  "atomic_write_json",
  "atomic_swap_with_rollback",
]);

function stripPythonStringsAndComments(source: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const triple = source.slice(i, i + 3) === ch.repeat(3);
      const quote = triple ? ch.repeat(3) : ch;
      out.push(" ");
      i += quote.length;
      while (i < source.length) {
        if (source[i] === "\\") {
          if (source[i + 1] === "\n") out.push("\n");
          i += 2;
          continue;
        }
        if (triple ? source.slice(i, i + 3) === quote : source[i] === quote) {
          i += quote.length;
          break;
        }
        if (source[i] === "\n") out.push("\n");
        i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function usesMarscodeAtomicHelper(text: string): boolean {
  const code = stripPythonStringsAndComments(text);
  const lines = code.split("\n");
  const importRe =
    /(?:^|\n)\s*from\s+marscode_rsi(?:\.(?:locks_and_io|calibration))?\s+import\s+(?:\(([^)]*)\)|([^\n]*))/g;
  for (const match of code.matchAll(importRe)) {
    const rawList = match[1] ?? match[2] ?? "";
    for (const part of rawList.split(",")) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const aliasMatch = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/.exec(
        cleaned,
      );
      if (!aliasMatch) continue;
      const imported = aliasMatch[1]!;
      const localName = aliasMatch[2] ?? imported;
      if (!MARSCODE_ATOMIC_HELPERS.has(imported)) continue;
      const defRe = new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${localName}\\b`);
      if (lines.some((ln) => defRe.test(ln))) continue;
      const callRe = new RegExp(`(?<![.\\w])${localName}\\s*\\(`);
      if (lines.some((ln) => callRe.test(ln))) return true;
    }
  }
  return false;
}

function normalizedPrefixOverlap(a: string, b: string): boolean {
  const na = a.replace(/^\.\//, "").replace(/\/+$/, "");
  const nb = b.replace(/^\.\//, "").replace(/\/+$/, "");
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

function checkL0(
  root: string,
  manifest: RsiManifest,
  modules: ReadonlyArray<string>,
  findings: RsiFinding[],
): void {
  const l0 = manifest.layers.l0_execution;
  const runnerText = readRepoFile(root, l0.runnerModule) ?? "";
  if (l0.timeoutHandling) {
    for (const file of modules) {
      const text = readRepoFile(root, file);
      if (!text || !file.endsWith(".py")) continue;
      for (const ln of findUnwrappedPythonTimeouts(text)) {
        findings.push({
          layer: "L0",
          severity: "fail",
          file,
          line: ln,
          message: "subprocess.run(..., timeout=...) is not guarded by except TimeoutExpired",
          fix: "wrap subprocess.run(..., timeout=...) in try/except subprocess.TimeoutExpired and emit a structured summary",
        });
      }
    }
  } else {
    findings.push({
      layer: "L0",
      severity: "fail",
      file: "rsi.json",
      line: null,
      message: "layers.l0_execution.timeoutHandling must be true",
      fix: "guard subprocess timeouts and set timeoutHandling: true",
    });
  }

  for (const file of modules) {
    const text = readRepoFile(root, file);
    if (!text) continue;
    const mtime = /\bst_mtime_ns\b|\bst_mtime\b/.exec(text);
    if (mtime) {
      findings.push({
        layer: "L0",
        severity: "fail",
        file,
        line: lineNumberOf(text, mtime.index),
        message: "uses filesystem mtime for fingerprinting/cache validation",
        fix: "replace mtime fingerprinting with content sha256 or blake3 hashing",
      });
    }
    const sizeBind = /\bmodel_file_size\b/.exec(text);
    if (sizeBind && !/\b(?:model_blake3|model_sha256)\b/.test(text)) {
      findings.push({
        layer: "L0",
        severity: "fail",
        file,
        line: lineNumberOf(text, sizeBind.index),
        message: "validates model calibration by file size instead of content hash",
        fix: "bind calibration artifacts with model_blake3 or model_sha256",
      });
    }
  }

  if (l0.atomicPromote) {
    const promotePath = l0.promoteModule ?? l0.runnerModule;
    const promoteText = readRepoFile(root, promotePath) ?? "";
    if (
      !/(?:os\.replace|renameSync|\brename\b)/.test(promoteText) &&
      !usesMarscodeAtomicHelper(promoteText)
    ) {
      findings.push({
        layer: "L0",
        severity: "fail",
        file: promotePath,
        line: null,
        message: "atomicPromote is true but no atomic rename/os.replace call was found",
        fix: "swap promoted symlinks/files atomically with os.replace and restore previous target on smoke failure",
      });
    }
    if (!/rollback|restore|prev_/.test(promoteText)) {
      findings.push({
        layer: "L0",
        severity: "fail",
        file: promotePath,
        line: null,
        message: "atomicPromote is true but no rollback/restore path was found",
        fix: "restore the previous symlink/bytes when post-swap smoke verification fails",
      });
    }
  }
  if (l0.remoteModule) {
    const remoteText = readRepoFile(root, l0.remoteModule) ?? "";
    if (!/\bfinally\s*:/.test(remoteText)) {
      findings.push({
        layer: "L0",
        severity: "fail",
        file: l0.remoteModule,
        line: null,
        message: "remote worker module lacks a finally: cleanup block",
        fix: "clean up remote scratch directories and process groups in a finally: block",
      });
    }
  }
  if (l0.pinnedBackend) {
    const gateText = readRepoFile(root, manifest.layers.l2_eval.gateModule) ?? "";
    if (
      !/--backend\b|eval_backend|GGML_BACKEND|CUDA_VISIBLE_DEVICES|HIP_VISIBLE_DEVICES/.test(
        `${runnerText}\n${gateText}`,
      )
    ) {
      findings.push({
        layer: "L0",
        severity: "fail",
        file: manifest.layers.l2_eval.gateModule,
        line: null,
        message: `pinnedBackend '${l0.pinnedBackend}' declared without backend pinning in gate/runner`,
        fix: "pass the pinned --backend flag consistently to baseline and candidate evaluations",
      });
    }
  }
}

function checkL1(root: string, manifest: RsiManifest, findings: RsiFinding[]): void {
  const l1 = manifest.layers.l1_data;
  const curateText = readRepoFile(root, l1.curationModule) ?? "";
  if (!curateText.includes(l1.groupSplitKey)) {
    findings.push({
      layer: "L1",
      severity: "fail",
      file: l1.curationModule,
      line: null,
      message: `groupSplitKey '${l1.groupSplitKey}' is not referenced in curationModule`,
      fix: `split and deduplicate evaluation holdouts by '${l1.groupSplitKey}'`,
    });
  }
  if (l1.judge) {
    if (l1.judge.pruneOnSkip) {
      findings.push({
        layer: "L1",
        severity: "fail",
        file: "rsi.json",
        line: null,
        message: "layers.l1_data.judge.pruneOnSkip must be false",
        fix: "preserve unjudged queues across skipped and rejected cycles",
      });
    }
    if (l1.prunerModule) {
      const pruneText = readRepoFile(root, l1.prunerModule) ?? "";
      const unjudgedDelete =
        /unjudged_queue\.json.*(?:unlink|remove)|unlink.*unjudged_queue\.json/.exec(pruneText);
      const quotedDelete = /["']unjudged_queue\.json["']/.exec(pruneText);
      if (unjudgedDelete || (quotedDelete && /\.unlink\(|\bos\.remove\(/.test(pruneText))) {
        const hit = unjudgedDelete ?? quotedDelete!;
        findings.push({
          layer: "L1",
          severity: "fail",
          file: l1.prunerModule,
          line: lineNumberOf(pruneText, hit.index),
          message: "pruner deletes unjudged_queue.json on cycle cleanup",
          fix: "never remove unjudged_queue.json during cycle pruning so pending captures are not lost",
        });
      }
    }
    const slaText = `${readRepoFile(root, manifest.layers.l0_execution.runnerModule) ?? ""}\n${readRepoFile(root, l1.judge.module) ?? ""}`;
    if (!/max_unjudged_backlog|max_judge_age_days|skipped_judge_stale|judge_stale/.test(slaText)) {
      findings.push({
        layer: "L1",
        severity: "fail",
        file: manifest.layers.l0_execution.runnerModule,
        line: null,
        message: "judge SLA check (backlog/freshness halt) not found in runner or judge module",
        fix: "halt weight training with skipped_judge_stale when unjudged backlog or label age exceeds SLA",
      });
    }
  }
}

function checkL2(root: string, manifest: RsiManifest, findings: RsiFinding[]): void {
  const l2 = manifest.layers.l2_eval;
  const combined = [
    readRepoFile(root, l2.gateModule) ?? "",
    readRepoFile(root, l2.statsModule) ?? "",
    readRepoFile(root, manifest.layers.l1_data.curationModule) ?? "",
  ].join("\n");
  if (!/holdout_ledger|holdoutLedger/i.test(combined)) {
    findings.push({
      layer: "L2",
      severity: "fail",
      file: l2.gateModule,
      line: null,
      message: "append-only holdout ledger reference not found in curation/gate/stats modules",
      fix: "track frozen holdouts in an append-only holdout_ledger.json",
    });
  }
  if (!/max_holdout_candidates|maxHoldoutCandidates/i.test(combined)) {
    findings.push({
      layer: "L2",
      severity: "fail",
      file: l2.gateModule,
      line: null,
      message: "maxHoldoutCandidates cap not enforced in curation/gate/stats modules",
      fix: "enforce a hard per-cycle holdout candidate cap (<= 2 for Tier 2+)",
    });
  }
  if (!/min_positive|minPositives|underpowered|MIN_BOOTSTRAP_CLASS_COUNT/i.test(combined)) {
    findings.push({
      layer: "L2",
      severity: "fail",
      file: l2.statsModule,
      line: null,
      message: "minimum positive-count power floor not found in stats/gate modules",
      fix: "quarantine slices below minPositives as underpowered instead of gating noisy F1 scores",
    });
  }
  if (
    manifest.tier >= 2 &&
    l2.cumulativeAnchorFloor &&
    !/anchor_floor|gen0|anchor_recall|CUMULATIVE_.*FLOOR|s4_anchor|baseline_anchor/i.test(combined)
  ) {
    findings.push({
      layer: "L2",
      severity: "fail",
      file: l2.gateModule,
      line: null,
      message: "cumulative gen-0 anchor floor check not found in gate/stats modules",
      fix: "enforce a cumulative recall/drift floor against the frozen gen-0 anchor in addition to parent deltas",
    });
  }
}

function checkL3L5L7(root: string, manifest: RsiManifest, findings: RsiFinding[]): void {
  if (manifest.layers.l3_router) {
    const l3 = manifest.layers.l3_router;
    const combined = `${readRepoFile(root, l3.calibrationFastPath) ?? ""}\n${l3.configModule ? (readRepoFile(root, l3.configModule) ?? "") : ""}`;
    if (!/promote_calibration|calibration_only|calib_only|fastpath/i.test(combined)) {
      findings.push({
        layer: "L3",
        severity: "fail",
        file: l3.calibrationFastPath,
        line: null,
        message: "Δφ calibration-only fast path not found in calibrationFastPath module",
        fix: "add a calibration-only promotion fast path with replay buffer and rollback",
      });
    }
    if (
      l3.biasAnchorMode === "gen0-clamped" &&
      !/anchor_bias|gen0|ref_bias|s4_bias|bias_anchor|max_bias_drift/i.test(combined)
    ) {
      findings.push({
        layer: "L3",
        severity: "fail",
        file: l3.calibrationFastPath,
        line: null,
        message: "biasAnchorMode is 'gen0-clamped' but no gen-0 anchor bias clamp was found",
        fix: "clamp bias relative to the frozen gen-0 anchor rather than capping only per-cycle step deltas",
      });
    }
  }
  const memText = readRepoFile(root, manifest.layers.l5_memory.memoryModule) ?? "";
  const missingKeys = SIM_REQUIRED_KEYS.filter((k) => !memText.includes(k));
  if (missingKeys.length > 0) {
    findings.push({
      layer: "L5",
      severity: "fail",
      file: manifest.layers.l5_memory.memoryModule,
      line: null,
      message: `attempt memory module missing required SIM schema field(s): ${missingKeys.join(", ")}`,
      fix: "record {problem_id, pre_predicted, post_fixed, missed, accepted} for every cycle including rejects",
    });
  }
  if (manifest.layers.l7_governance) {
    const { readOnlyLockedPaths, editableMetaPaths } = manifest.layers.l7_governance;
    for (const locked of readOnlyLockedPaths) {
      for (const editable of editableMetaPaths) {
        if (normalizedPrefixOverlap(locked, editable)) {
          findings.push({
            layer: "L7",
            severity: "fail",
            file: "rsi.json",
            line: null,
            message: `locked path '${locked}' overlaps editable meta path '${editable}'`,
            fix: "keep L0/L2/auditor locked paths strictly disjoint from editableMetaPaths",
          });
        }
      }
    }
  }
}

export function evaluateRsiManifest(root: string, manifest: RsiManifest): RsiEvaluation {
  const findings: RsiFinding[] = [];
  const excepted = sizeExceptions(root);
  validateReferencedFiles(root, manifest, findings);
  validateRsiDir(root, manifest, findings);

  const { modules, truncated, walkLimitHit } = listRsiModules(root, manifest, MAX_SCAN_MODULES);
  if (modules.length === 0) {
    findings.push({
      layer: "Structure",
      severity: "fail",
      file: manifest.rsiDir ?? "rsi.json",
      line: null,
      message: "no RSI modules discovered for evaluation",
      fix: "point rsiDir and layer module fields at real source files",
    });
  }
  if (truncated || walkLimitHit) {
    findings.push({
      layer: "Structure",
      severity: "fail",
      file: manifest.rsiDir ?? NodePath.posix.dirname(manifest.entrypoint),
      line: null,
      message: truncated
        ? `RSI module scan exceeded ${MAX_SCAN_MODULES}-module safety ceiling`
        : `RSI directory scan exceeded ${MAX_WALK_ENTRIES}-entry cap`,
      fix: truncated
        ? "narrow rsiDir to the RSI module directory or split non-RSI code out of rsiDir"
        : "narrow rsiDir to the RSI module directory and remove extraneous files",
    });
    const errors = findings.filter((f) => f.severity === "fail");
    const warnings = findings.filter((f) => f.severity === "warn");
    return {
      tier: manifest.tier,
      regime: manifest.regime,
      moduleCount: modules.length,
      layersVerified: [],
      antiPlaybookClean: false,
      findings,
      errors,
      warnings,
    };
  }

  checkModuleSizes(root, modules, excepted, findings);

  checkL0(root, manifest, modules, findings);
  checkL1(root, manifest, findings);
  checkL2(root, manifest, findings);
  checkL3L5L7(root, manifest, findings);
  const antiPlaybookClean = scanAntiPlaybookKnobs(
    root,
    modules,
    manifest.antiPlaybook.noCoarseBitmaskGrid,
    findings,
  );

  const errors = findings.filter((f) => f.severity === "fail");
  const warnings = findings.filter((f) => f.severity === "warn");
  const failedLayers = new Set(errors.map((e) => e.layer));
  const layerMap: ReadonlyArray<readonly [string, string]> = [
    ["l0_execution", "L0"],
    ["l1_data", "L1"],
    ["l2_eval", "L2"],
    ["l3_router", "L3"],
    ["l4_adaptation", "L4"],
    ["l5_memory", "L5"],
    ["l6_search", "L6"],
    ["l7_governance", "L7"],
  ];
  const required = new Set(requiredLayersForTier(manifest.tier));
  const layersVerified = layerMap
    .filter(([key, label]) => required.has(key) && !failedLayers.has(label))
    .map(([, label]) => label);
  return {
    tier: manifest.tier,
    regime: manifest.regime,
    moduleCount: modules.length,
    layersVerified,
    antiPlaybookClean,
    findings,
    errors,
    warnings,
  };
}
