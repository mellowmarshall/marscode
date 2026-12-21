// oxlint-disable effecttsgo/node-builtin-import -- Reads the PR body file and validates playbook.json + repo-emitted evidence receipts.
/**
 * `playbook check`: evidence-only declaration, ratchet, contract-intent, and
 * `playbook-evidence/v1` receipt validator. Never executes repo checks itself.
 */
import * as NodeFS from "node:fs";

import {
  bypassReason,
  exceptionChanges,
  EXCEPTIONS_SOURCE,
  installedExceptionsPath,
  readExceptionsFile,
  repoBypasses,
  type Bypasses,
} from "./bypass.ts";
import {
  CONTRACT_NAMES,
  contractsOf,
  contractSettings,
  DECLARATION,
  evidenceDirOf,
  loadDeclaration,
  optedOut,
  parseDeclarationText,
  type DeclarationData,
} from "./declaration.ts";
import { validateSectionEvidence } from "./evidence.ts";
import { gateBase, git, readWorktreeFile, repoName, showFile, type GateBase } from "./git.ts";
import { capabilityObservations, type ProofObservation } from "./ciProofs.ts";
import { intentGate } from "./intent.ts";
import { judgeIssueBacked, trackedFileScope } from "./exceptionApproval.ts";
import type { IssueLookup } from "./exceptionIssues.ts";
import { declarationRatchet, reportedCommandChanges } from "./ratchet.ts";
import { exitCodeFor, failed, passed, unproven, type CheckResult } from "./result.ts";
import { checkRsiContract } from "./rsiCheck.ts";
import { checkRustBuildHygiene } from "./rustBuildCheck.ts";
import { checkShipDeployDeclaration } from "./shipDeployCheck.ts";
import { isRecord } from "./strictJson.ts";

export const ALL_GATE_NAMES: ReadonlyArray<string> = [...CONTRACT_NAMES, "ci"];

/** Asks the owner (the guard broker) to let REASON through; true when granted. */
export type OverrideAsk = (reason: string) => Promise<boolean>;

export interface CheckOptions {
  readonly root: string;
  readonly repo: string;
  readonly contracts?: ReadonlyArray<string> | undefined;
  readonly body?: string | null | undefined;
  readonly bypasses: Bypasses;
  /** YYYY-MM-DD */
  readonly today: string;
  readonly base?: GateBase | undefined;
  readonly override?: OverrideAsk | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Whether an issue is open (default: gh); an issue-backed size exception needs it open. */
  readonly issueState?: IssueLookup | undefined;
  /** Aborting stops the run cleanly. */
  readonly signal?: AbortSignal | undefined;
}

export interface CheckReport {
  readonly repo: string;
  readonly base: string | null;
  readonly results: ReadonlyArray<CheckResult>;
  readonly reported: ReadonlyArray<string>;
  readonly proofCoverage?: readonly ProofObservation[];
  readonly exitCode: number;
}

const noOverride: OverrideAsk = async () => false;

async function held(
  check: string,
  problems: ReadonlyArray<string>,
  okSummary: string,
  ask: OverrideAsk,
  fix: string,
): Promise<CheckResult> {
  if (problems.length === 0) return passed(check, okSummary);
  if (await ask(`${check}: ${problems.join("; ").slice(0, 360)}`)) {
    return passed(check, `${problems.length} loosening(s) under the owner's approval for this PR`);
  }
  return failed(check, `${problems[0]!} (needs the owner's approval)`, {
    errors: problems,
    fix: `${fix}; or submit: the ship queue asks the owner once for the pull request (playbook check never asks)`,
  });
}

function readBody(options: CheckOptions): string | null {
  if (options.body !== undefined) return options.body;
  const path = (options.env ?? process.env).SHIP_QUEUE_BODYFILE;
  if (!path) return null;
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function parseJsonOrEmpty(text: string | null): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
}

/** Validate `playbook.json`, its ratchet, and every declared section's `playbook-evidence/v1` receipt. */
export async function runCheck(options: CheckOptions): Promise<CheckReport> {
  const { root, repo, bypasses } = options;
  const ask = options.override ?? noOverride;
  const allWhy = bypassReason(bypasses, "*");
  if (allWhy) {
    const results: CheckResult[] = [passed("playbook", `bypassed by owner (${allWhy})`)];
    const exceptionsHead = readWorktreeFile(root, EXCEPTIONS_SOURCE);
    let baseSha: string | null = options.base?.sha ?? null;
    if (exceptionsHead !== null) {
      const base = options.base ?? gateBase(root, options.env);
      baseSha = base.sha;
      if (base.sha) {
        const changes = exceptionChanges(
          parseJsonOrEmpty(exceptionsHead),
          parseJsonOrEmpty(showFile(root, base.sha, EXCEPTIONS_SOURCE)),
        );
        results.push(
          await held("exceptions", changes, "no exception added", ask, "remove the entry"),
        );
      } else {
        results.push(
          unproven("exceptions", base.problem ?? "no base", { fix: "git fetch origin" }),
        );
      }
    }
    return { repo, base: baseSha, results, reported: [], exitCode: exitCodeFor(results) };
  }
  const decl = loadDeclaration(root);
  if (decl.data === null || decl.errors.length > 0) {
    const results = [failed("declaration", decl.errors[0] ?? "invalid", { errors: decl.errors })];
    return { repo, base: null, results, reported: [], exitCode: exitCodeFor(results) };
  }
  const head = decl.data;
  const evidenceDir = evidenceDirOf(head);
  const base = options.base ?? gateBase(root, options.env);
  const results: CheckResult[] = [passed("declaration", "playbook.json is valid")];
  const baseText = base.sha ? showFile(root, base.sha, "playbook.json") : null;
  // Presence, not truthiness: an empty base playbook.json exists and must parse.
  const baseParsed = baseText !== null ? parseDeclarationText(baseText, { base: true }) : null;
  const baseInvalid =
    baseParsed !== null && (baseParsed.data === null || baseParsed.errors.length > 0);
  const baseData = baseInvalid ? null : (baseParsed?.data ?? null);
  let reported: ReadonlyArray<string> = [];
  const proofCoverage: ProofObservation[] = [];
  if (!base.sha) {
    results.push(unproven("ratchet", base.problem ?? "no base", { fix: "git fetch origin" }));
  } else if (bypassReason(bypasses, "ratchet")) {
    results.push(passed("ratchet", `bypassed by owner (${bypassReason(bypasses, "ratchet")})`));
  } else if (baseParsed && baseInvalid) {
    // A base declaration that exists but is empty, does not parse, or breaks the schema cannot
    // be compared: never a silent pass.
    results.push(
      unproven(
        "ratchet",
        `the base's playbook.json is not a valid declaration: ${baseParsed.errors[0] ?? "?"}`,
        {
          fix: "repair playbook.json on the base branch first",
        },
      ),
    );
  } else {
    const effectiveBase: DeclarationData = baseData ?? { contracts: {} };
    const ratchet = declarationRatchet(
      head,
      effectiveBase,
      (rel) => readWorktreeFile(root, rel),
      (rel) => showFile(root, base.sha!, rel),
      (rel) => trackedFileScope(root, rel),
    );
    const issues = await judgeIssueBacked(root, ratchet.issueBacked, options);
    reported = reportedCommandChanges(head, effectiveBase);
    const accepted =
      issues.accepted.length > 0
        ? `; ${issues.accepted.length} size exception(s) with an open issue (§1.3): ${issues.accepted.join(", ")}`
        : "";
    const result = await held(
      "ratchet",
      [...ratchet.problems, ...issues.problems],
      "playbook.json only tightens",
      ask,
      "restore the setting, or name an open refactor issue in a one-file size exception (§1.3)",
    );
    results.push(
      result.status === "PASS" ? { ...result, summary: result.summary + accepted } : result,
    );
  }
  const exceptionsHead = readWorktreeFile(root, EXCEPTIONS_SOURCE);
  if (base.sha && exceptionsHead !== null) {
    const changes = exceptionChanges(
      parseJsonOrEmpty(exceptionsHead),
      parseJsonOrEmpty(showFile(root, base.sha, EXCEPTIONS_SOURCE)),
    );
    results.push(await held("exceptions", changes, "no exception added", ask, "remove the entry"));
  }

  const wanted = options.contracts && options.contracts.length > 0 ? options.contracts : null;
  const body = readBody(options);

  for (const name of CONTRACT_NAMES) {
    if (wanted && !wanted.includes(name)) continue;
    if (options.signal?.aborted) {
      results.push(unproven(name, "the run was cancelled before this check started"));
      continue;
    }
    const why = bypassReason(bypasses, name);
    if (why) {
      results.push(passed(name, `bypassed by owner (${why})`));
      continue;
    }
    const raw = contractsOf(head)[name];
    if (name === "rsi") {
      results.push(
        ...checkRsiContract({
          root,
          raw,
          evidenceDir,
          explicitlyRequested: wanted !== null,
          env: options.env,
        }),
      );
      continue;
    }
    if (raw === undefined) {
      results.push(
        unproven(
          name,
          'contract is neither declared nor opted out with {"none": "<reason>"} (§1.2)',
          {
            fix: `declare contracts.${name} or opt out with {"none": "<reason>"} in playbook.json`,
          },
        ),
      );
      continue;
    }
    if (optedOut(raw)) {
      results.push(passed(name, `not applicable: ${String((raw as { none: unknown }).none)}`));
      continue;
    }
    const settings = contractSettings(head, name);
    if (name === "intent") {
      if (isRecord(settings.contracts)) {
        results.push(
          ...intentGate(root, settings, base.sha, body, options.env, (changes) => {
            if (isRecord(head.ci) && isRecord(head.ci.proofs)) {
              reported = [...reported, ...capabilityObservations(changes)];
            }
          }),
        );
      } else {
        results.push(
          validateSectionEvidence({ root, section: name, settings, evidenceDir, env: options.env }),
        );
      }
      continue;
    }
    results.push(
      validateSectionEvidence({ root, section: name, settings, evidenceDir, env: options.env }),
    );
    if (name === "fleet" && !bypassReason(bypasses, "ship-deploy")) {
      const shipDeployFailure = checkShipDeployDeclaration(root, settings);
      if (shipDeployFailure) results.push(shipDeployFailure);
    }
  }

  const runCi = wanted === null || wanted.includes("ci");
  if (runCi) {
    if (options.signal?.aborted) {
      results.push(unproven("ci", "the run was cancelled before this check started"));
    } else {
      const why = bypassReason(bypasses, "ci");
      if (why) {
        results.push(passed("ci", `bypassed by owner (${why})`));
      } else if (head.ci === undefined) {
        results.push(
          unproven(
            "ci",
            'ci block is neither declared nor opted out with {"none": "<reason>"} (§1.2, §14)',
            {
              fix: 'declare ci or opt out with {"none": "<reason>"} in playbook.json',
            },
          ),
        );
      } else if (optedOut(head.ci)) {
        results.push(
          passed("ci", `not applicable: ${String((head.ci as { none: unknown }).none)}`),
        );
      } else {
        const ciSettings = isRecord(head.ci) ? head.ci : {};
        results.push(
          validateSectionEvidence({
            root,
            section: "ci",
            settings: ciSettings,
            reportProof: (coverage) => {
              reported = [...reported, ...coverage.reports];
              proofCoverage.push(...coverage.observations);
            },
            evidenceDir,
            env: options.env,
            baseSha: base.sha,
          }),
        );
      }
    }
  }

  if (
    (wanted === null || wanted.includes("ci") || wanted.includes("rust-build")) &&
    !bypassReason(bypasses, "rust-build")
  ) {
    const rustBuildFailure = checkRustBuildHygiene(root, head, base.sha);
    if (rustBuildFailure) results.push(rustBuildFailure);
  }

  return {
    repo,
    base: base.sha,
    results,
    reported,
    ...(proofCoverage.length ? { proofCoverage } : {}),
    exitCode: exitCodeFor(results),
  };
}

const MAX_COMMITTED_DECLARATION_BYTES = 512 * 1024;
const HEX_COMMIT_RE = /^[0-9a-f]{40}$/;

type CommittedFileRead =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "missing"; readonly reason: string }
  | { readonly kind: "error"; readonly reason: string };

function readCommittedRegularFile(
  root: string,
  ref: string,
  rel: string,
  maxBytes?: number,
): CommittedFileRead {
  if (!rel || rel.startsWith("/") || /[\0\r\n]/.test(rel) || rel.split("/").includes("..")) {
    return { kind: "error", reason: `${rel || "path"} is outside the repo` };
  }
  const ls = git(root, ["ls-tree", "-z", "--end-of-options", ref, "--", `:(literal)${rel}`]);
  if (ls.code !== 0) return { kind: "error", reason: `cannot inspect ${rel} at ${ref}` };
  const entry = ls.stdout.replace(/\0$/, "");
  if (!entry) return { kind: "missing", reason: `${rel} is missing at ${ref}` };
  if (!entry.endsWith(`\t${rel}`)) {
    return { kind: "error", reason: `${rel} is missing at ${ref}` };
  }
  const mode = entry.split(" ")[0];
  if (mode !== "100644" && mode !== "100755") {
    return { kind: "error", reason: `${rel} is not a regular file at ${ref}` };
  }
  const text = showFile(root, ref, rel);
  if (text === null) return { kind: "error", reason: `${rel} could not be read at ${ref}` };
  if (maxBytes !== undefined && Buffer.byteLength(text, "utf8") > maxBytes) {
    return { kind: "error", reason: `${rel} is larger than 512 KiB` };
  }
  return { kind: "ok", text };
}

function resolveMergeBaseSha(root: string, baseRef: string, tipRef: string): string | null {
  if (!baseRef || baseRef.startsWith("-") || /[\0\r\n]/.test(baseRef)) return null;
  if (!tipRef || tipRef.startsWith("-") || /[\0\r\n]/.test(tipRef)) return null;
  const res = git(root, ["merge-base", "--end-of-options", baseRef, tipRef]);
  const sha = res.stdout.trim().toLowerCase();
  return res.code === 0 && HEX_COMMIT_RE.test(sha) ? sha : null;
}

export interface PlaybookDeclarationApprovalDecision {
  readonly requiresApproval: boolean;
  readonly reasons: ReadonlyArray<string>;
  readonly accepted?: ReadonlyArray<string> | undefined;
}

/**
 * Evaluates committed `playbook.json` at `tipSha` (default `HEAD`) against `merge-base(baseRef, tip)`
 * via the ratchet and §1.3 open-issue check; fails closed on loosenings or invalid files.
 */
export async function evaluatePlaybookDeclarationApproval(input: {
  readonly root: string;
  readonly baseRef: string;
  readonly tipSha?: string | undefined;
  readonly ownRepo?: string | undefined;
  readonly bypasses?: Bypasses | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly issueState?: IssueLookup | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<PlaybookDeclarationApprovalDecision> {
  const tipRef = input.tipSha?.trim().toLowerCase() || "HEAD";
  if (tipRef !== "HEAD" && !HEX_COMMIT_RE.test(tipRef)) {
    return { requiresApproval: true, reasons: ["invalid tip commit for playbook.json ratchet"] };
  }
  const repoShortName = input.ownRepo?.trim()
    ? (input.ownRepo.trim().split("/").at(-1) ?? repoName(input.root))
    : repoName(input.root);
  const bypasses =
    input.bypasses ??
    repoBypasses(readExceptionsFile(installedExceptionsPath(input.env)), repoShortName);
  if (bypassReason(bypasses, "*") || bypassReason(bypasses, "ratchet")) {
    return { requiresApproval: false, reasons: [] };
  }
  const mergeBase = resolveMergeBaseSha(input.root, input.baseRef, tipRef);
  if (!mergeBase) {
    return {
      requiresApproval: true,
      reasons: ["cannot resolve merge-base for playbook.json ratchet"],
    };
  }
  const headFile = readCommittedRegularFile(
    input.root,
    tipRef,
    DECLARATION,
    MAX_COMMITTED_DECLARATION_BYTES,
  );
  if (headFile.kind !== "ok") {
    return { requiresApproval: true, reasons: [headFile.reason] };
  }
  const headParsed = parseDeclarationText(headFile.text);
  if (headParsed.data === null || headParsed.errors.length > 0) {
    return {
      requiresApproval: true,
      reasons: headParsed.errors.length > 0 ? headParsed.errors : ["playbook.json is invalid"],
    };
  }
  const baseFile = readCommittedRegularFile(
    input.root,
    mergeBase,
    DECLARATION,
    MAX_COMMITTED_DECLARATION_BYTES,
  );
  if (baseFile.kind === "error") {
    return { requiresApproval: true, reasons: [baseFile.reason] };
  }
  let baseData: DeclarationData;
  if (baseFile.kind === "missing") {
    baseData = { contracts: {} };
  } else {
    const baseParsed = parseDeclarationText(baseFile.text, { base: true });
    if (baseParsed.data === null || baseParsed.errors.length > 0) {
      return {
        requiresApproval: true,
        reasons: [`base playbook.json is invalid: ${baseParsed.errors[0] ?? "?"}`],
      };
    }
    baseData = baseParsed.data;
  }
  const readAt =
    (ref: string) =>
    (rel: string): string | null => {
      const file = readCommittedRegularFile(input.root, ref, rel);
      return file.kind === "ok" ? file.text : null;
    };
  const ratchet = declarationRatchet(
    headParsed.data,
    baseData,
    readAt(tipRef),
    readAt(mergeBase),
    (rel) => trackedFileScope(input.root, rel, tipRef),
  );
  const issues = await judgeIssueBacked(input.root, ratchet.issueBacked, {
    issueState: input.issueState,
    env: input.env,
    signal: input.signal,
    ownRepo: input.ownRepo,
  });
  const problems = [...ratchet.problems, ...issues.problems];
  return {
    requiresApproval: problems.length > 0,
    reasons: problems,
    ...(issues.accepted.length > 0 ? { accepted: issues.accepted } : {}),
  };
}
