import * as NodeUtil from "node:util";

import type { CliIo } from "./cli.ts";
import { contractSettings, evidenceDirOf, loadDeclaration, optedOut } from "./declaration.ts";
import { validateSectionEvidence } from "./evidence.ts";
import {
  EXIT_FAIL,
  EXIT_UNPROVEN,
  EXIT_USAGE,
  failed,
  passed,
  renderResult,
  type CheckResult,
} from "./result.ts";
import { detectAiWork } from "./rsiDetect.ts";
import { evaluateRsiManifest, type RsiEvaluation } from "./rsiEvaluate.ts";
import { loadRsiManifest, RSI_MANIFEST } from "./rsiSchema.ts";
import { isRecord } from "./strictJson.ts";

export interface CheckRsiInput {
  readonly root: string;
  readonly raw: unknown;
  readonly evidenceDir: string;
  readonly explicitlyRequested: boolean;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/**
 * Evaluate `contracts.rsi` for `playbook check`:
 * - Non-AI repo without declaration: silent when running full check, PASS when requested explicitly.
 * - AI/ML/RSI repo without declaration or opted out: FAIL loudly instructing `playbook rsi-init`.
 * - Active declaration: run static `rsiEvaluate` AND validate `.playbook/evidence/rsi.json`.
 */
export function checkRsiContract(input: CheckRsiInput): ReadonlyArray<CheckResult> {
  const { root, raw, evidenceDir, explicitlyRequested, env } = input;
  if (raw === undefined) {
    const detection = detectAiWork(root);
    if (!detection.hasAiWork) {
      return explicitlyRequested
        ? [passed("rsi", "not applicable: no AI/ML/RSI work detected")]
        : [];
    }
    const sample = detection.signals.slice(0, 4).map((s) => `${s.file} (${s.detail})`);
    return [
      failed(
        "rsi",
        `AI/ML/RSI work detected (${detection.signals.length} signal(s)) without contracts.rsi (§17)`,
        {
          errors: sample,
          files: detection.signals.slice(0, 6).map((s) => s.file),
          fix: "run 'playbook rsi-init' (or 'ship-queue init --rsi') to scaffold contracts.rsi and rsi.json (§17)",
        },
      ),
    ];
  }
  if (optedOut(raw)) {
    const detection = detectAiWork(root);
    if (!detection.hasAiWork) {
      return [passed("rsi", `not applicable: ${String((raw as { none: unknown }).none)}`)];
    }
    return [
      failed("rsi", "cannot opt out of contracts.rsi while AI/ML/RSI code is present (§17.1)", {
        errors: detection.signals.slice(0, 4).map((s) => `${s.file}: ${s.detail}`),
        files: detection.signals.slice(0, 6).map((s) => s.file),
        fix: "remove 'none', run 'playbook rsi-init', and implement rsi.json (or request an owner waiver)",
      }),
    ];
  }
  const settings = isRecord(raw) ? raw : {};
  const manifestPath =
    typeof settings.file === "string" && settings.file.trim() ? settings.file.trim() : RSI_MANIFEST;
  const loaded = loadRsiManifest(root, manifestPath);
  if (loaded.data === null || loaded.errors.length > 0) {
    return [
      failed("rsi", `${manifestPath}: ${loaded.errors[0] ?? "invalid manifest"}`, {
        errors: loaded.errors,
        files: [manifestPath],
        fix: `fix ${manifestPath} and re-run 'playbook rsi-check'`,
      }),
    ];
  }
  const mismatchErrors: string[] = [];
  if (typeof settings.tier === "number" && settings.tier !== loaded.data.tier) {
    mismatchErrors.push(
      `contracts.rsi.tier (${settings.tier}) does not match ${manifestPath} tier (${loaded.data.tier})`,
    );
  }
  if (typeof settings.regime === "string" && settings.regime !== loaded.data.regime) {
    mismatchErrors.push(
      `contracts.rsi.regime '${settings.regime}' does not match ${manifestPath} regime '${loaded.data.regime}'`,
    );
  }
  if (mismatchErrors.length > 0) {
    return [
      failed("rsi", mismatchErrors[0]!, {
        errors: mismatchErrors,
        files: ["playbook.json", manifestPath],
        fix: `align tier and regime between playbook.json contracts.rsi and ${manifestPath}`,
      }),
    ];
  }
  const evalResult = evaluateRsiManifest(root, loaded.data);
  if (evalResult.errors.length > 0) {
    return [
      failed(
        "rsi",
        `${evalResult.errors.length} RSI invariant violation(s) (Tier ${evalResult.tier})`,
        {
          errors: evalResult.errors.map(formatFinding),
          files: [
            ...new Set(evalResult.errors.map((e) => e.file).filter((f): f is string => Boolean(f))),
          ],
          fix: evalResult.errors[0]!.fix,
        },
      ),
    ];
  }
  return [
    validateSectionEvidence({
      root,
      section: "rsi",
      settings: {
        ...settings,
        tier: settings.tier ?? loaded.data.tier,
        regime: settings.regime ?? loaded.data.regime,
      },
      evidenceDir,
      env,
    }),
  ];
}

function formatFinding(f: {
  readonly layer: string;
  readonly file: string | null;
  readonly line: number | null;
  readonly message: string;
}): string {
  const loc = f.file ? (f.line ? `${f.file}:${f.line}` : f.file) : "(manifest)";
  return `[${f.layer}] ${loc}: ${f.message}`;
}

function formatScorecard(ev: RsiEvaluation, evidenceResult: CheckResult | null): string {
  const lines = [
    `RSI CHECK: ${ev.errors.length === 0 && (!evidenceResult || evidenceResult.status === "PASS") ? "PASS" : "FAIL"} (Tier ${ev.tier}, regime=${ev.regime}, modules=${ev.moduleCount}, antiPlaybookClean=${String(ev.antiPlaybookClean)})`,
    `Verified layers: ${ev.layersVerified.length > 0 ? ev.layersVerified.join(", ") : "none"}`,
  ];
  for (const finding of ev.findings) {
    const tag = finding.severity === "fail" ? "FAIL" : "WARN";
    lines.push(`  [${tag}] ${formatFinding(finding)}`);
    lines.push(`         fix: ${finding.fix}`);
  }
  if (evidenceResult) lines.push(renderResult(evidenceResult));
  return `${lines.join("\n")}\n`;
}

export function cmdRsiCheck(root: string, args: ReadonlyArray<string>, io: CliIo): number {
  const { values } = NodeUtil.parseArgs({
    args: [...args],
    options: {
      tier: { type: "string" },
      evidence: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  let overrideTier: 1 | 2 | 3 | undefined;
  if (values.tier !== undefined) {
    if (values.tier !== "1" && values.tier !== "2" && values.tier !== "3") {
      io.err(`playbook rsi-check: --tier must be 1, 2, or 3 (got '${values.tier}')\n`);
      return EXIT_USAGE;
    }
    overrideTier = Number(values.tier) as 1 | 2 | 3;
  }

  const decl = loadDeclaration(root);
  const rsiSettings = contractSettings(decl.data, "rsi");
  const manifestPath =
    typeof rsiSettings.file === "string" && rsiSettings.file.trim()
      ? rsiSettings.file.trim()
      : RSI_MANIFEST;
  const loaded = loadRsiManifest(root, manifestPath);
  const detection = detectAiWork(root);
  if (loaded.data === null || loaded.errors.length > 0) {
    const payload = {
      ok: false,
      manifest: manifestPath,
      hasAiWork: detection.hasAiWork,
      signals: detection.signals,
      errors: loaded.errors,
    };
    if (values.json) io.out(`${JSON.stringify(payload, null, 2)}\n`);
    else {
      const head = detection.hasAiWork
        ? `FAIL rsi-check: AI/ML/RSI work detected (${detection.signals.length} signal(s)), and ${manifestPath} is missing or invalid\n`
        : `FAIL rsi-check: ${manifestPath} is missing or invalid\n`;
      io.out(head);
      for (const err of loaded.errors) io.out(`  - ${err}\n`);
      io.out("  fix: run 'playbook rsi-init' (or 'ship-queue init --rsi') to scaffold rsi.json\n");
    }
    return EXIT_FAIL;
  }

  if (overrideTier !== undefined && overrideTier < loaded.data.tier) {
    io.err(
      `playbook rsi-check: --tier ${overrideTier} cannot lower manifest tier ${loaded.data.tier}\n`,
    );
    return EXIT_USAGE;
  }
  const mismatchErrors: string[] = [];
  if (typeof rsiSettings.tier === "number" && rsiSettings.tier !== loaded.data.tier) {
    mismatchErrors.push(
      `contracts.rsi.tier (${rsiSettings.tier}) does not match ${manifestPath} tier (${loaded.data.tier})`,
    );
  }
  if (typeof rsiSettings.regime === "string" && rsiSettings.regime !== loaded.data.regime) {
    mismatchErrors.push(
      `contracts.rsi.regime '${rsiSettings.regime}' does not match ${manifestPath} regime '${loaded.data.regime}'`,
    );
  }
  if (mismatchErrors.length > 0) {
    if (values.json)
      io.out(
        `${JSON.stringify({ ok: false, manifest: manifestPath, errors: mismatchErrors }, null, 2)}\n`,
      );
    else {
      io.out(`FAIL rsi-check: ${mismatchErrors[0]!}\n`);
      for (const e of mismatchErrors.slice(1)) io.out(`  - ${e}\n`);
      io.out(
        `  fix: align tier and regime between playbook.json contracts.rsi and ${manifestPath}\n`,
      );
    }
    return EXIT_FAIL;
  }
  const effective = overrideTier ? { ...loaded.data, tier: overrideTier } : loaded.data;
  const evaluation = evaluateRsiManifest(root, effective);
  const evidenceResult = values.evidence
    ? validateSectionEvidence({
        root,
        section: "rsi",
        settings: { ...rsiSettings, tier: effective.tier, regime: effective.regime },
        evidenceDir: evidenceDirOf(decl.data),
        env: io.env,
      })
    : null;

  const ok =
    evaluation.errors.length === 0 && (!evidenceResult || evidenceResult.status === "PASS");
  if (values.json) {
    io.out(
      `${JSON.stringify({ ok, manifest: manifestPath, evaluation, ...(evidenceResult ? { evidence: evidenceResult } : {}) }, null, 2)}\n`,
    );
  } else {
    io.out(formatScorecard(evaluation, evidenceResult));
  }
  return ok
    ? 0
    : evidenceResult && evaluation.errors.length === 0
      ? evidenceResult.status === "UNPROVEN"
        ? EXIT_UNPROVEN
        : EXIT_FAIL
      : EXIT_FAIL;
}
