// oxlint-disable effecttsgo/node-builtin-import -- `ship-queue preflight`: the submit's checks, the review gate, the house stages and the playbook check, with no job.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { SubcommandIo } from "./cliSubcommands.ts";
import type { ShipDeclaration } from "./declaration.ts";
import { extractBaseStepTree } from "./declarationValidation.ts";
import { gitOut } from "./gitQueries.ts";
import { houseSecretScan, runDeclaredSecretScan } from "./houseSecretScan.ts";
import { houseTrackedJunk } from "./junkGate.ts";
import { checkSubmission, type CheckedSubmission } from "./submit.ts";
import { findReviewLog, parseSubmitReviewFlags } from "./submitReview.ts";
import type { ShipQueueDeps } from "./types.ts";

const PREFLIGHT_USAGE =
  "usage: preflight [--review REVIEWFILE] [--review-thread THREAD_ID] [WORKTREE] [BODYFILE]";
const PLAYBOOK_CONTRACTS = ["design", "size", "fleet", "actions", "optimization"];

function refuse(io: SubcommandIo, why: string): number {
  io.stderr(`ship-queue: ${why}\n`);
  return 1;
}

function emit(io: SubcommandIo, text: string): void {
  if (text) io.stdout(`${text.replace(/\n+$/, "")}\n`);
}

/** The repo's `ship_secret_scan` from the base's step tree, given BASE TIP; scratch state stays in a temp dir. */
async function declaredSecretScan(
  deps: ShipQueueDeps,
  io: SubcommandIo,
  checked: CheckedSubmission,
  decl: ShipDeclaration,
  branch: string,
  tip: string,
): Promise<number | null> {
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ship-queue-steps-"));
  try {
    const stepTree = NodePath.join(scratch, "base");
    const extracted = await extractBaseStepTree({
      run: deps.run,
      primary: checked.primary,
      baseSha: checked.baseSha,
      decl,
      destDir: stepTree,
    });
    if (!extracted.ok) {
      return refuse(io, `cannot extract the steps of ${checked.remote}/${checked.baseBranch}`);
    }
    const scan = await runDeclaredSecretScan({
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
        queueRoot: NodePath.join(scratch, "queue"),
        stepTree,
        dataRoot: io.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "",
        worktreeRoot: decl.worktreeRoot || undefined,
      },
      cmdline: decl.secretScan.trim(),
      base: checked.baseSha,
      tip,
    });
    emit(io, scan.output);
    return scan.ok ? null : 1;
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

/** `playbook -C WT check CONTRACTS --ship [--pr-body BODY]` over the contracts the repo declares. */
async function playbookCheck(
  deps: ShipQueueDeps,
  io: SubcommandIo,
  worktree: string,
  baseSha: string,
  bodyPath: string,
): Promise<number> {
  let contracts: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(worktree, "playbook.json"), "utf8"),
    );
    const c = (parsed as { contracts?: unknown } | null)?.contracts;
    if (c && typeof c === "object" && !Array.isArray(c)) contracts = c as Record<string, unknown>;
  } catch {
    contracts = {};
  }
  const want = [...PLAYBOOK_CONTRACTS, ...(bodyPath ? ["intent"] : [])];
  const args = ["-C", worktree, "check", ...want.filter((k) => k in contracts), "--ship"];
  if (bodyPath) args.push("--pr-body", bodyPath);
  let res;
  try {
    res = await deps.run({
      command: "playbook",
      args,
      cwd: worktree,
      env: { SHIP_QUEUE_ONTO: baseSha },
    });
  } catch {
    return refuse(io, "playbook is not installed on this host");
  }
  if (res.stdout) io.stdout(res.stdout);
  if (res.stderr) io.stderr(res.stderr);
  return res.exitCode;
}

/** `ship-queue preflight [--review REVIEWFILE] [--review-thread THREAD_ID] [WORKTREE] [BODYFILE]`. */
export async function runPreflightSubcommand(
  _root: string,
  args: ReadonlyArray<string>,
  io: SubcommandIo,
  deps: ShipQueueDeps,
): Promise<number> {
  const parsed = parseSubmitReviewFlags(args, PREFLIGHT_USAGE, "preflight");
  if (!parsed.ok) return refuse(io, parsed.reason);
  const pos = parsed.rest;
  if (pos.length > 2) return refuse(io, PREFLIGHT_USAGE);
  const resolve = (p: string) => NodePath.resolve(io.cwd, p);
  let wt = pos[0] ?? ".";
  let body = pos[1] ?? "";
  if (
    pos.length === 1 &&
    NodeFS.existsSync(resolve(pos[0]!)) &&
    NodeFS.statSync(resolve(pos[0]!)).isFile()
  ) {
    wt = ".";
    body = pos[0]!;
  }
  const worktree = resolve(wt);
  if (!NodeFS.existsSync(NodePath.join(worktree, ".git")))
    return refuse(io, `not a git checkout: ${wt}`);
  const branch = await gitOut(deps.run, worktree, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (!branch) return refuse(io, `worktree ${worktree} is on a detached HEAD`);

  let bodyPath = "";
  let bodyText: string | undefined;
  if (body) {
    bodyPath = resolve(body);
    try {
      bodyText = NodeFS.readFileSync(bodyPath, "utf8");
    } catch {
      return refuse(io, `body file not readable: ${body}`);
    }
  }
  const reviewFile = parsed.review.file ? resolve(parsed.review.file) : undefined;
  if (reviewFile) {
    try {
      NodeFS.accessSync(reviewFile, NodeFS.constants.R_OK);
    } catch {
      return refuse(io, `review file not readable: ${parsed.review.file}`);
    }
  }
  const checked = await checkSubmission(deps, { worktree, branch, body: bodyText });
  if (!checked.ok) return refuse(io, checked.reason);
  const { baseSha, decl } = checked.value;
  if (!baseSha) return refuse(io, `cannot resolve the base of ${worktree}`);
  const tip = checked.value.headSha;
  if (bodyPath || reviewFile || parsed.review.thread) {
    const review = findReviewLog({
      review: { file: reviewFile, thread: parsed.review.thread },
      bodyPath: bodyPath || undefined,
      submitterThread: io.env.T3CODE_THREAD_ID,
      t3Home: io.env.T3CODE_HOME,
    });
    if (!review.ok) return refuse(io, review.why || "missing adversarial code review log");
  }

  const secret = await houseSecretScan(
    deps.run,
    worktree,
    baseSha,
    tip,
    Boolean(io.env.SHIP_QUEUE_ALLOWLIST_OK),
  );
  emit(io, secret.output);
  if (!secret.ok) return 1;
  if (decl?.secretScan.trim()) {
    const failed = await declaredSecretScan(deps, io, checked.value, decl, branch, tip);
    if (failed !== null) return failed;
  }
  const junk = await houseTrackedJunk(deps.run, worktree, baseSha, tip, decl?.junkAllow ?? []);
  emit(io, junk.output);
  if (!junk.ok) return 1;
  if (NodeFS.existsSync(NodePath.join(worktree, "playbook.json"))) {
    const rc = await playbookCheck(deps, io, worktree, baseSha, bodyPath);
    if (rc !== 0) return rc;
  }
  emit(
    io,
    `preflight ok: ${decl?.repo || checked.value.repo} ${branch} (${baseSha.slice(0, 12)}..${tip.slice(0, 12)})`,
  );
  return 0;
}
