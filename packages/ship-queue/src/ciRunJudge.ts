// oxlint-disable effecttsgo/node-builtin-import -- The CI run judge reads the change's playbook.json and times its selector on this host.
/**
 * The judge of one CI run (PLAYBOOK §14): every run of a repo's CI the queue makes is held to the change's own
 * playbook.json `ci` block (`parallel`, `select`, `always`), never the base's. The queue runs ci.select itself (a CI
 * never chooses its own selection), then reads the selection and the runlog suite lines the CI printed.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { CiRun, stageLines } from "./ciRunJudgeRecord.ts";
import { judgeRun } from "./ciRunJudgeRules.ts";
import { allowlistedStepBaseEnv } from "./stepEnv.ts";
import type { ProcessRunner } from "./types.ts";

/** A selector answers in seconds; at this bound the run fails as unselected. */
const SELECT_LIMIT_S = 10;
/** The CI rule failures an owner override may pass; a judge fault never. */
const OVERRIDABLE = new Set(["ci_unselected", "ci_unmeasured", "ci_serial"]);

/** The change's own ci block, read from its tree: what the run is judged by. */
interface OwnCiBlock {
  /** ci.parallel when it is an integer of 2 or more, or `"auto"`, else null. */
  readonly parallel: number | "auto" | null;
  /** ci.select when it is one line, trimmed; "" when none. */
  readonly select: string;
  readonly always: ReadonlyArray<string>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The value of PLAYBOOK_JSON's `ci` key when it is an object, else null (any unreadable file is no block). */
function ciBlockOf(text: string): Record<string, unknown> | null {
  try {
    const doc: unknown = JSON.parse(text);
    return isRecord(doc) && isRecord(doc.ci) ? doc.ci : null;
  } catch {
    return null;
  }
}

function adoptedParallel(v: unknown): number | "auto" | null {
  if (v === "auto") return "auto";
  return typeof v === "number" && Number.isInteger(v) && v >= 2 ? v : null;
}

function resolvedJudgeParallel(
  declared: number | "auto",
  effectiveWorkers: number | undefined,
): number {
  const hostWorkers =
    typeof effectiveWorkers === "number" &&
    Number.isInteger(effectiveWorkers) &&
    effectiveWorkers >= 1
      ? effectiveWorkers
      : undefined;
  if (declared === "auto") return hostWorkers ?? 2;
  return hostWorkers !== undefined ? Math.min(declared, hostWorkers) : declared;
}

function ownCiBlock(worktree: string): OwnCiBlock {
  let text = "";
  try {
    text = NodeFS.readFileSync(NodePath.join(worktree, "playbook.json"), "utf8");
  } catch {
    // No playbook.json: no ci block.
  }
  const ci = ciBlockOf(text) ?? {};
  const select = typeof ci.select === "string" && !ci.select.includes("\n") ? ci.select.trim() : "";
  const always = Array.isArray(ci.always)
    ? ci.always.flatMap((a) =>
        typeof a === "string" && a.trim() && !a.includes("\n") ? [a.trim()] : [],
      )
    : [];
  return { parallel: adoptedParallel(ci.parallel), select, always };
}

/**
 * Whether this run is judged. Because the queue runs the candidate's own CI scripts, a run is
 * judged whenever either the candidate worktree or the base commit declares `ci.parallel >= 2`.
 * A base this run cannot read is judged, never skipped.
 */
export async function ciRunIsJudged(input: {
  run: ProcessRunner;
  worktree: string;
  base: string;
}): Promise<{ readonly judged: boolean; readonly line: string }> {
  const { run, worktree, base } = input;
  if (ownCiBlock(worktree).parallel !== null) return { judged: true, line: "" };
  const readable =
    base !== "" &&
    (
      await run({
        command: "git",
        args: ["-C", worktree, "rev-parse", "-q", "--verify", `${base}^{commit}`],
        cwd: worktree,
      })
    ).exitCode === 0;
  if (!readable) {
    return {
      judged: true,
      line: `ci-run: judged: the base (${base || "none"}) cannot be read, so its adoption of runlog is not known (PLAYBOOK §14)`,
    };
  }
  const shown = await run({
    command: "git",
    args: ["-C", worktree, "show", `${base}:playbook.json`],
    cwd: worktree,
  });
  const ci = shown.exitCode === 0 ? ciBlockOf(shown.stdout) : null;
  if (ci !== null && adoptedParallel(ci.parallel) !== null) return { judged: true, line: "" };
  return {
    judged: false,
    line: "ci-run: not judged: neither the change nor the base has adopted runlog yet (PLAYBOOK §14)",
  };
}

/**
 * Runs SELECT in WORKTREE as the queue's own selector run: the step allowlist's environment (no CI token, no forge or
 * Doppler login) plus PLAYBOOK_BASE, its own session under a 10 s bound, its output into a file (a process it leaves
 * behind holds no pipe open). Returns what it printed and how long it took, in microseconds.
 */
async function runSelector(
  run: ProcessRunner,
  worktree: string,
  base: string,
  select: string,
): Promise<{ readonly expect: string; readonly us: number; readonly exitCode: number }> {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ship-queue-ci-select-"));
  const outFile = NodePath.join(dir, "out");
  try {
    const env = { ...allowlistedStepBaseEnv(process.env), PLAYBOOK_BASE: base };
    const t0 = performance.now();
    const res = await run({
      command: "bash",
      args: ["-c", 'bash -c "$1" </dev/null >"$2" 2>/dev/null', "ci-select", select, outFile],
      cwd: worktree,
      env,
      replaceEnv: true,
      timeoutMs: SELECT_LIMIT_S * 1000,
    });
    const us = Math.floor((performance.now() - t0) * 1000);
    let expect = "";
    try {
      expect = NodeFS.readFileSync(outFile, "utf8");
    } catch {
      // The selector printed nothing.
    }
    return { expect, us, exitCode: res.exitCode };
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

type Verdict =
  | { readonly ok: true; readonly lines: ReadonlyArray<string> }
  | { readonly ok: false; readonly reason: string; readonly lines: ReadonlyArray<string> };

/** A failed run's last lines: overridden when the caller proved the owner's override for this queued job's CI rule failure. */
function failed(
  lines: ReadonlyArray<string>,
  reason: string,
  runId: string,
  overrideOk: boolean,
): Verdict {
  if (overrideOk && OVERRIDABLE.has(reason) && /^[0-9]+$/.test(runId)) {
    return { ok: true, lines: [...lines, `ci-run OVERRIDDEN: ${reason} (owner submit override)`] };
  }
  return { ok: false, reason, lines: [...lines, `ci-run FAILED: ${reason} (PLAYBOOK §14)`] };
}

/**
 * The verdict on one run: OUTPUT is what the CI stage printed (stage lines `  +SSSS.sss | text` when stamped), held
 * to the selection the change's own ci.select gives when run on WORKTREE against BASE, and to measured parallelism.
 * RUN_ID is the job id (a hand run's own name, which no override ever passes).
 */
export async function judgeCiRun(input: {
  run: ProcessRunner;
  runId: string;
  worktree: string;
  base: string;
  output: string;
  effectiveWorkers?: number | undefined;
  overrideOk?: boolean;
}): Promise<
  | { readonly ok: true; readonly lines: ReadonlyArray<string> }
  | { readonly ok: false; readonly reason: string; readonly lines: ReadonlyArray<string> }
> {
  const overrideOk = input.overrideOk === true;
  const own = ownCiBlock(input.worktree);
  const lines: string[] = [];
  let expect = "";
  if (own.select) {
    const sel = await runSelector(input.run, input.worktree, input.base, own.select);
    expect = sel.expect;
    lines.push(
      `ci-run: ci.select ran in ${Math.floor(sel.us / 1_000_000)}.${Math.floor((sel.us % 1_000_000) / 100_000)}s`,
    );
    if (sel.us >= SELECT_LIMIT_S * 1_000_000 || sel.exitCode === 124) {
      lines.push("ci-run: ci.select took 10 s or more; it must answer in seconds (PLAYBOOK §14)");
      return failed(lines, "ci_unselected", input.runId, overrideOk);
    }
    if (sel.exitCode !== 0) {
      lines.push(`ci-run: ci.select failed (exit ${sel.exitCode}) (PLAYBOOK §14)`);
      return failed(lines, "ci_unselected", input.runId, overrideOk);
    }
  }
  if (own.parallel === null) {
    lines.push(
      "ci-run: playbook.json ci.parallel is not 2 or more, so the run cannot be judged (PLAYBOOK §14)",
    );
    return failed(lines, "ci_unmeasured", input.runId, overrideOk);
  }
  const judgeParallel = resolvedJudgeParallel(own.parallel, input.effectiveWorkers);
  // The judge's own fault: a named reason, never an empty one, and never overridden.
  let fault: string;
  try {
    const record = new CiRun(stageLines(input.output));
    if (record.fault === null) {
      const verdict = judgeRun(record, judgeParallel, expect, own.always);
      if (verdict.ok) return { ok: true, lines: [...lines, ...verdict.lines] };
      return failed([...lines, ...verdict.lines], verdict.reason, input.runId, overrideOk);
    }
    fault = record.fault;
  } catch (error) {
    fault = error instanceof Error ? `${error.name}: ${error.message}` : `Error: ${String(error)}`;
  }
  lines.push(`ci-run: the judge failed: ${fault}`);
  return failed(lines, "ci_judge_error", input.runId, overrideOk);
}
