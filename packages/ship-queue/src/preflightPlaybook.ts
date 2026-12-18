// oxlint-disable effecttsgo/node-builtin-import -- Pre-submit Playbook gate, optional `ship_preflight` evidence emitter, and quiet failures-only formatting.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { SubcommandIo } from "./cliSubcommands.ts";
import type { ShipDeclaration } from "./declaration.ts";
import { extractBaseStepTree } from "./declarationValidation.ts";
import { jobEvidenceDir } from "./jobStore.ts";
import type { CheckedSubmission } from "./submit.ts";
import { runLocalStep } from "./stepRunner.ts";
import type { ShipQueueDeps } from "./types.ts";

const PLAYBOOK_CONTRACTS = ["design", "size", "fleet", "actions", "optimization"];
const MAX_FAILURE_OUTPUT_CHARS = 4_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Keeps only `FAIL`/`UNPROVEN` lines and their indented detail/files/fix lines, dropping `PASS` spam. */
export function formatPlaybookFailuresOnly(output: string): string {
  const lines = output.split("\n");
  const kept: string[] = [];
  let inFailureBlock = false;
  for (const line of lines) {
    if (line.startsWith("FAIL ") || line.startsWith("UNPROVEN ")) {
      inFailureBlock = true;
      kept.push(line);
      continue;
    }
    if (line.startsWith("PASS ") || line.trim().length === 0) {
      inFailureBlock = false;
      continue;
    }
    if (inFailureBlock && /^\s+/.test(line)) {
      kept.push(line);
    } else {
      inFailureBlock = false;
    }
  }
  const result = kept.length > 0 ? kept.join("\n") : output.trim();
  if (result.length <= MAX_FAILURE_OUTPUT_CHARS) return result;
  return `${result.slice(0, MAX_FAILURE_OUTPUT_CHARS)}\n...(truncated)`;
}

/** Defer only when there are zero `UNPROVEN` lines and every `FAIL` is owner-approvable ratchet/exceptions. */
export function isOwnerApprovablePlaybookFailure(output: string): boolean {
  const lines = output.split("\n");
  if (lines.some((l) => l.startsWith("UNPROVEN "))) return false;
  const failLines = lines.filter((l) => l.startsWith("FAIL "));
  if (failLines.length === 0) return false;
  return failLines.every((l) => l.startsWith("FAIL ratchet:") || l.startsWith("FAIL exceptions:"));
}

type ParsedPlaybookContracts =
  | { readonly ok: true; readonly contracts: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string };

function readPlaybookContracts(worktree: string): ParsedPlaybookContracts {
  const file = NodePath.join(worktree, "playbook.json");
  let raw: string;
  try {
    raw = NodeFS.readFileSync(file, "utf8");
  } catch (err) {
    return {
      ok: false,
      reason: `cannot read playbook.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      reason: `invalid playbook.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!isRecord(parsed)) {
    return { ok: false, reason: "invalid playbook.json: root must be a JSON object" };
  }
  const c = parsed.contracts;
  if (c !== undefined && !isRecord(c)) {
    return { ok: false, reason: "invalid playbook.json: contracts must be a JSON object" };
  }
  return { ok: true, contracts: (c as Record<string, unknown> | undefined) ?? {} };
}

function isLiveIntentContract(spec: unknown): boolean {
  if (!isRecord(spec)) return false;
  if (typeof spec.none === "string" && spec.none.trim().length > 0) return true;
  return isRecord(spec.contracts);
}

/** Runs `decl.preflight` from the base step tree into an isolated external `PLAYBOOK_EVIDENCE_DIR`. */
async function runDeclaredPreflightEmitter(
  deps: ShipQueueDeps,
  io: SubcommandIo,
  checked: CheckedSubmission,
  decl: ShipDeclaration,
  branch: string,
  tip: string,
  scratch: string,
  queueRoot: string,
  quietOnPass: boolean,
): Promise<boolean> {
  const stepTree = NodePath.join(scratch, "base");
  const extracted = await extractBaseStepTree({
    run: deps.run,
    primary: checked.primary,
    baseSha: checked.baseSha,
    decl,
    destDir: stepTree,
  });
  if (!extracted.ok) {
    io.stderr(`ship-queue: cannot extract the steps of ${checked.remote}/${checked.baseBranch}\n`);
    return false;
  }
  const res = await runLocalStep({
    run: deps.run,
    mode: "plain",
    ctx: {
      jobId: "preflight",
      repo: decl.repo || checked.repo,
      primary: checked.primary,
      worktree: checked.worktree,
      branch,
      baseRef: decl.baseRef || `${checked.remote}/${checked.baseBranch}`,
      baseSha: checked.baseSha,
      ontoSha: checked.baseSha,
      tipSha: tip,
      ghRepo: decl.ghRepo || checked.repo,
      queueRoot,
      stepTree,
      dataRoot: io.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "",
      worktreeRoot: decl.worktreeRoot || undefined,
    },
    cmdline: decl.preflight.trim(),
    baseEnv: io.env,
  });
  const combined = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
  if (res.exitCode !== 0) {
    if (combined) {
      const clipped =
        combined.length > MAX_FAILURE_OUTPUT_CHARS
          ? `${combined.slice(0, MAX_FAILURE_OUTPUT_CHARS)}\n...(truncated)`
          : combined;
      io.stdout(`${clipped}\n`);
    } else {
      io.stderr(`ship-queue: ship_preflight exited ${res.exitCode}\n`);
    }
    return false;
  }
  if (!quietOnPass && combined) {
    io.stdout(`${combined}\n`);
  }
  return true;
}

export async function runPlaybookPreflightGate(input: {
  readonly deps: ShipQueueDeps;
  readonly io: SubcommandIo;
  readonly checked: CheckedSubmission;
  readonly branch: string;
  readonly bodyPath: string;
  readonly mode: "preflight" | "submit";
  readonly safeTmpDir: () => string;
}): Promise<{ readonly ok: boolean; readonly exitCode: number }> {
  const { deps, io, checked, branch, bodyPath, mode, safeTmpDir } = input;
  const { worktree, baseSha, decl, headSha: tip } = checked;
  const quietOnPass = mode === "submit";

  const parsed = readPlaybookContracts(worktree);
  if (!parsed.ok) {
    io.stderr(`ship-queue: ${parsed.reason}\n`);
    return { ok: false, exitCode: 1 };
  }

  let scratch = "";
  let evidenceDir = "";
  try {
    if (decl?.preflight.trim()) {
      scratch = NodeFS.mkdtempSync(NodePath.join(safeTmpDir(), "ship-queue-preflight-"));
      const queueRoot = NodePath.join(scratch, "queue");
      evidenceDir = jobEvidenceDir(queueRoot, "preflight");
      NodeFS.mkdirSync(evidenceDir, { recursive: true });
      const emitted = await runDeclaredPreflightEmitter(
        deps,
        io,
        checked,
        decl,
        branch,
        tip,
        scratch,
        queueRoot,
        quietOnPass,
      );
      if (!emitted) return { ok: false, exitCode: 1 };
    }

    let selected: string[];
    if (mode === "submit" && !evidenceDir) {
      // Without a fast preflight emitter, run only live non-evidence intent checks so
      // declaration/ratchet/exceptions/intent run fast and stale CI receipts never break submit.
      if (bodyPath && isLiveIntentContract(parsed.contracts.intent)) {
        selected = ["intent"];
      } else {
        return { ok: true, exitCode: 0 };
      }
    } else {
      const want = [...PLAYBOOK_CONTRACTS, ...(bodyPath ? ["intent"] : [])];
      selected = want.filter((k) => k in parsed.contracts);
      if (mode === "submit" && selected.length === 0) {
        return { ok: true, exitCode: 0 };
      }
    }

    const args = ["-C", worktree, "check", ...selected, "--ship"];
    if (bodyPath) args.push("--pr-body", bodyPath);
    const env: Record<string, string> = { SHIP_QUEUE_ONTO: baseSha };
    if (evidenceDir) {
      env.PLAYBOOK_EVIDENCE_DIR = evidenceDir;
      env.PLAYBOOK_EVIDENCE_JOB = "preflight";
    }

    let res;
    try {
      res = await deps.run({ command: "playbook", args, cwd: worktree, env });
    } catch {
      io.stderr("ship-queue: playbook is not installed on this host\n");
      return { ok: false, exitCode: 1 };
    }

    if (res.exitCode === 0) {
      if (!quietOnPass) {
        if (res.stdout) io.stdout(res.stdout);
        if (res.stderr) io.stderr(res.stderr);
      }
      return { ok: true, exitCode: 0 };
    }

    const combined = `${res.stdout}\n${res.stderr}`;
    if (mode === "submit" && isOwnerApprovablePlaybookFailure(combined)) {
      io.stdout(
        "ship-queue: playbook ratchet/exception diff will request owner approval in the queue worker\n",
      );
      return { ok: true, exitCode: 0 };
    }

    if (quietOnPass) {
      const compact = formatPlaybookFailuresOnly(combined);
      if (compact) io.stdout(`${compact}\n`);
    } else {
      if (res.stdout) io.stdout(res.stdout);
      if (res.stderr) io.stderr(res.stderr);
    }
    return { ok: false, exitCode: res.exitCode };
  } finally {
    if (scratch) NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}
