// oxlint-disable effecttsgo/node-builtin-import -- `ship-queue preflight`: the submit's checks, the review gate, the house stages and the playbook check, with no job.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { SubcommandIo } from "./cliSubcommands.ts";
import { gitOut } from "./gitQueries.ts";
import {
  parseSubmitAndPreflightFlags,
  runLocalPreflightGates,
  stageAndCommitWorktree,
} from "./preflightChecks.ts";
import { bodyProblem, checkSubmission } from "./submit.ts";
import { findReviewLog } from "./submitReview.ts";
import type { ShipQueueDeps } from "./types.ts";

const PREFLIGHT_USAGE =
  "usage: preflight [--review REVIEWFILE] [--review-thread THREAD_ID] [--commit MSG] [--add PATH]... [WORKTREE] [BODYFILE]";

function refuse(io: SubcommandIo, why: string): number {
  io.stderr(`ship-queue: ${why}\n`);
  return 1;
}

/** `ship-queue preflight [--review REVIEWFILE] [--review-thread THREAD_ID] [--commit MSG] [--add PATH]... [WORKTREE] [BODYFILE]`. */
export async function runPreflightSubcommand(
  _root: string,
  args: ReadonlyArray<string>,
  io: SubcommandIo,
  deps: ShipQueueDeps,
): Promise<number> {
  const parsed = parseSubmitAndPreflightFlags(args, {
    usage: PREFLIGHT_USAGE,
    verb: "preflight",
  });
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
    const bodyWhy = bodyProblem(bodyText);
    if (bodyWhy) return refuse(io, bodyWhy);
  }
  const reviewFile = parsed.flags.review.file ? resolve(parsed.flags.review.file) : undefined;
  if (reviewFile) {
    try {
      NodeFS.accessSync(reviewFile, NodeFS.constants.R_OK);
    } catch {
      return refuse(io, `review file not readable: ${parsed.flags.review.file}`);
    }
  }

  if (parsed.flags.commitMessage) {
    const committed = await stageAndCommitWorktree(
      deps.run,
      worktree,
      parsed.flags.commitMessage,
      parsed.flags.addPaths,
    );
    if (!committed.ok) return refuse(io, committed.reason);
    if (committed.committed && committed.sha) {
      io.stdout(`committed ${branch} ${committed.sha.slice(0, 12)}\n`);
    }
  }
  const checked = await checkSubmission(deps, { worktree, branch, body: bodyText });
  if (!checked.ok) return refuse(io, checked.reason);
  const { baseSha, decl, headSha: tip } = checked.value;
  if (!baseSha) return refuse(io, `cannot resolve the base of ${worktree}`);
  if (bodyPath || reviewFile || parsed.flags.review.thread) {
    const review = findReviewLog({
      review: { file: reviewFile, thread: parsed.flags.review.thread },
      bodyPath: bodyPath || undefined,
      submitterThread: io.env.T3CODE_THREAD_ID,
      t3Home: io.env.T3CODE_HOME,
    });
    if (!review.ok) return refuse(io, review.why || "missing adversarial code review log");
  }

  const gates = await runLocalPreflightGates(
    deps,
    io,
    checked.value,
    branch,
    bodyPath,
    "preflight",
  );
  if (!gates.ok) return gates.exitCode || 1;
  io.stdout(
    `preflight ok: ${decl?.repo || checked.value.repo} ${branch} (${baseSha.slice(0, 12)}..${tip.slice(0, 12)})\n`,
  );
  return 0;
}
