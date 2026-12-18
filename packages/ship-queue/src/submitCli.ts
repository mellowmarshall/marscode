// oxlint-disable effecttsgo/node-builtin-import -- One-shot `ship-queue submit` CLI handler: optional `--commit`, inline preflight gates, job creation, and broker binding.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { bindGuardJob } from "@t3tools/guard-protocol/client";

import type { CliIo, CliOptions } from "./cli.ts";
import { gitOut } from "./gitQueries.ts";
import { jobLogPath } from "./jobStore.ts";
import {
  parseSubmitAndPreflightFlags,
  runLocalPreflightGates,
  stageAndCommitWorktree,
} from "./preflightChecks.ts";
import { bodyProblem, checkSubmission, submitJob } from "./submit.ts";
import { findReviewLog } from "./submitReview.ts";
import type { ShipQueueDeps } from "./types.ts";

const SUBMIT_USAGE =
  "usage: submit [--review REVIEWFILE] [--review-thread THREAD_ID] [--commit MSG] [--add PATH]... [--skip-preflight] [--no-start] WORKTREE BRANCH TITLE BODYFILE";

export async function runSubmitCli(input: {
  readonly root: string;
  readonly rest: ReadonlyArray<string>;
  readonly usage: string;
  readonly deps: ShipQueueDeps;
  readonly io: CliIo;
  readonly options: CliOptions;
  readonly identifyThread: () => Promise<string>;
  readonly startWorker: (root: string, jobId?: string) => string;
  readonly watcherBlock: (id: string, bound: boolean) => string;
}): Promise<number> {
  const { root, rest, usage, deps, io, options, identifyThread, startWorker, watcherBlock } = input;
  const parsed = parseSubmitAndPreflightFlags(rest, { usage: SUBMIT_USAGE, verb: "submit" });
  if (!parsed.ok) {
    io.stderr(`ship-queue: refused: ${parsed.reason}\n`);
    return 64;
  }
  if (parsed.rest.length !== 4) {
    io.stderr(usage);
    return 64;
  }
  const [worktree, branch, title, bodyFile] = parsed.rest as [string, string, string, string];
  if (!worktree || !branch || !bodyFile) {
    io.stderr(usage);
    return 64;
  }
  const resolvedWorktree = NodePath.resolve(io.cwd, worktree);
  const resolvedBodyPath = NodePath.resolve(io.cwd, bodyFile);
  let body: string;
  try {
    body = NodeFS.readFileSync(resolvedBodyPath, "utf8");
  } catch {
    io.stderr(`ship-queue: refused: body file not readable: ${bodyFile}\n`);
    return 1;
  }
  if (!title.trim()) {
    io.stderr("ship-queue: refused: title is empty\n");
    return 1;
  }
  const bodyWhy = bodyProblem(body);
  if (bodyWhy) {
    io.stderr(`ship-queue: refused: ${bodyWhy}\n`);
    return 1;
  }
  const resolvedReviewFile = parsed.flags.review.file
    ? NodePath.resolve(io.cwd, parsed.flags.review.file)
    : undefined;
  if (resolvedReviewFile) {
    try {
      NodeFS.accessSync(resolvedReviewFile, NodeFS.constants.R_OK);
    } catch {
      io.stderr(`ship-queue: refused: review file not readable: ${parsed.flags.review.file}\n`);
      return 1;
    }
  }
  if (parsed.flags.commitMessage) {
    const committed = await stageAndCommitWorktree(
      deps.run,
      resolvedWorktree,
      parsed.flags.commitMessage,
      parsed.flags.addPaths,
      branch,
    );
    if (!committed.ok) {
      io.stderr(`ship-queue: refused: ${committed.reason}\n`);
      return 1;
    }
    if (committed.committed && committed.sha) {
      io.stdout(`committed ${branch} ${committed.sha.slice(0, 12)}\n`);
    }
  }
  const thread = await identifyThread();
  const reviewInput = {
    file: resolvedReviewFile,
    thread: parsed.flags.review.thread,
    bodyPath: resolvedBodyPath,
    t3Home: io.env.T3CODE_HOME,
  };
  if (!parsed.flags.skipPreflight) {
    const checked = await checkSubmission(deps, {
      worktree: resolvedWorktree,
      branch,
      title,
      body,
    });
    if (!checked.ok) {
      io.stderr(`ship-queue: refused: ${checked.reason}\n`);
      return 1;
    }
    const headTime =
      (await gitOut(deps.run, resolvedWorktree, [
        "show",
        "-s",
        "--format=%cI",
        checked.value.headSha,
      ])) ?? "";
    const reviewCheck = findReviewLog({
      review: reviewInput,
      bodyText: body,
      bodyPath: resolvedBodyPath,
      submitterThread: thread,
      t3Home: io.env.T3CODE_HOME,
      repo: checked.value.repo,
      branch,
      worktree: resolvedWorktree,
      head: checked.value.headSha,
      headTime,
    });
    if (!reviewCheck.ok) {
      io.stderr(`ship-queue: refused: ${reviewCheck.why}\n`);
      return 1;
    }
    const gates = await runLocalPreflightGates(
      deps,
      io,
      checked.value,
      branch,
      resolvedBodyPath,
      "submit",
    );
    if (!gates.ok) return gates.exitCode || 1;
  }
  const res = await submitJob(deps, {
    worktree: resolvedWorktree,
    branch,
    title,
    body,
    identity: { session: io.env.SHIP_QUEUE_AGENT_SESSION, thread },
    review: reviewInput,
  });
  if (!res.ok) {
    io.stderr(`ship-queue: refused: ${res.reason}\n`);
    return 1;
  }
  for (const warning of res.warnings) io.stderr(`ship-queue: warning: ${warning}\n`);
  let unboundWhy = thread ? "" : "the guard broker could not verify your agent thread";
  if (thread) {
    const bind = options.bindJob ?? (async (req) => bindGuardJob({ ...req, env: { ...io.env } }));
    const raw = await bind({ jobId: res.id, worktree: res.record.worktree, branch });
    const bound = typeof raw === "boolean" ? { ok: raw } : raw;
    if (!bound.ok) {
      const reason = bound.error?.trim() ? ` (${bound.error.trim()})` : "";
      unboundWhy = `the guard broker did not bind this job to your thread${reason}`;
    }
  }
  if (unboundWhy) {
    io.stderr(
      `ship-queue: warning: ${unboundWhy}; if the job changes protected files it fails with reason=unbound instead of asking the owner. Cancel it and run ship-queue submit again from your agent thread's shell while T3 Code is running\n`,
    );
  }
  io.stdout(
    `job=${res.id} log=${jobLogPath(root, res.id)}\n${watcherBlock(res.id, Boolean(res.record.thread_id?.trim()))}\n`,
  );
  if (!parsed.flags.noStart) io.stdout(`${startWorker(root, res.id)}\n`);
  return 0;
}
