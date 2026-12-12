// oxlint-disable effecttsgo/node-builtin-import -- `ship-queue pass enter STAGE -- STEP ARGS...`: a step's own first line, where a direct run becomes the recorded run.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { declaredStepPaths } from "./declaration.ts";
import { readDefaultDeclaration, passGitOf } from "./passRepo.ts";
import { passRunReady, runPassRun } from "./passRun.ts";
import { passGit, passStageCommand } from "./passTree.ts";
import { PassRefusal, isPassStage, type PassContext } from "./passTypes.ts";

/** Both paths name one file (`test -ef`). */
function sameFile(a: string, b: string): boolean {
  try {
    const sa = NodeFS.statSync(a);
    const sb = NodeFS.statSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

/**
 * The step's first line, by hand. It runs the step again as it is (`bash STEP ARGS` with
 * SHIP_QUEUE_PASS_ENTERED=1) when the run cannot be the recorded one, with one line on stderr when
 * a record is not possible now; otherwise it runs as `pass run --entered STAGE DIR`. Either way
 * the exit status is the step's own: a direct run is never refused.
 */
export async function runPassEnter(
  ctx: PassContext,
  stage: string,
  stepArgv: ReadonlyArray<string>,
): Promise<number> {
  const asIs = async (why?: string): Promise<number> => {
    if (why) {
      ctx.io.stderr(
        `ship-queue: this run of the ${stage} stage is not recorded: ${why}. The step runs as it is\n`,
      );
    }
    const res = await ctx.pass.execRun({
      command: "bash",
      args: [...stepArgv],
      cwd: ctx.io.cwd,
      env: { ...definedEnv(ctx.io.env), SHIP_QUEUE_PASS_ENTERED: "1" },
      replaceEnv: true,
    });
    return res.exitCode;
  };
  if (!isPassStage(stage)) return asIs();
  // Inside a queue stage the shell passes the line itself; a caller that reached here set it by hand.
  if (ctx.io.env.SHIP_QUEUE_JOB) return asIs();
  const [step = "", ...args] = stepArgv;
  const stepPath = NodePath.resolve(ctx.io.cwd, step);
  const g = passGitOf(ctx);
  // The repo is the one the step is in, and the step is its declared one, with the declared arguments.
  const found = await readDefaultDeclaration(g, NodePath.dirname(stepPath));
  if (!found || !found.decl.passStages.includes(stage)) return asIs();
  const { wt, ref, decl } = found;
  const declared = passStageCommand(decl, stage).trim().split(/\s+/).filter(Boolean);
  if (
    !sameFile(stepPath, NodePath.join(wt, declared[0] ?? "")) ||
    args.join(" ") !== declared.slice(1).join(" ")
  ) {
    return asIs();
  }
  const changed = await passGit(g, wt, [
    "diff",
    "--quiet",
    ref,
    "HEAD",
    "--",
    ...declaredStepPaths(decl),
  ]);
  if (changed.exitCode !== 0) {
    return asIs("this branch changes the step scripts, and a recorded run uses the base's");
  }
  let body = "";
  if (stage === "ci") {
    body = ctx.io.env.SHIP_QUEUE_BODYFILE ?? "";
    if (!body || !readable(NodePath.resolve(ctx.io.cwd, body))) {
      return asIs(
        `the CI reads the PR body, and none is known here. To record it: ship-queue pass run ci ${wt} BODYFILE`,
      );
    }
  }
  // The question alone: a refusal here ends only it, and its reason is the line.
  const quiet = { ...ctx, io: { ...ctx.io, stderr: () => {} } };
  try {
    const ready = await passRunReady(quiet, stage, wt, body);
    ready.cleanup();
  } catch (err) {
    if (err instanceof PassRefusal) return asIs(err.message);
    throw err;
  }
  const repoName = decl.repo;
  ctx.io.stderr(
    `ship-queue: this is the ${stage} stage of ${repoName}, which records passes: it runs as \`ship-queue pass run ${stage} ${wt}\`\n`,
  );
  return runPassRun(ctx, true, stage, wt, body);
}

function readable(file: string): boolean {
  try {
    NodeFS.accessSync(file, NodeFS.constants.R_OK);
    return NodeFS.statSync(file).isFile();
  } catch {
    return false;
  }
}

function definedEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}
