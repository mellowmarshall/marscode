// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Runs a repo's declared body check, install, and CI before its merge, timing each step.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ciOutputPath, combinedOutput, runCiSteps, type CiStep } from "./ciSteps.ts";
import type { RemoteStep } from "./ciRemote.ts";
import {
  declaredStepPaths,
  parseShipDeclaration,
  scriptOfCommand,
  type ShipDeclaration,
} from "./declaration.ts";
import { declarationKeyProblems } from "./declarationKeys.ts";
import { extractBaseStepTree } from "./declarationValidation.ts";
import { failureExcerpt } from "./failureExcerpt.ts";
import { failureStageSummary } from "./failureSummary.ts";
import { jobPassRecord, jobPassReuse } from "./jobPassRecords.ts";
import { checkoutIsPinned, git, gitOut, passKey } from "./gitQueries.ts";
import { planPrePush, prePushStep } from "./prePushCi.ts";
import { appendLog, jobBodyPath, jobDir, mark, readJob, updateJob } from "./jobStore.ts";
import { runLocalStep, type StepJobContext } from "./stepRunner.ts";
import type { JobRecord, ShipQueueDeps, StepTiming } from "./types.ts";

const MINUTE_MS = 60_000;
const BODY_TIMEOUT_MS = 5 * MINUTE_MS;
const INSTALL_TIMEOUT_MS = 30 * MINUTE_MS;
export const CI_TIMEOUT_MS = 90 * MINUTE_MS;
const MERGE_TIMEOUT_MS = 10 * MINUTE_MS;

export type StepsOutcome =
  | { readonly kind: "pass" }
  | { readonly kind: "wait" }
  | { readonly kind: "fail"; readonly reason: string };

const stepTreePath = (root: string, id: string) =>
  NodePath.join(jobDir(root, id), "work", "step-tree");

/**
 * The declaration at COMMIT, the pull request's own rebased head: a change ships by the steps it
 * carries, so a change to the steps proves itself in its own CI. A commit with no
 * `.tree-guard.conf` declares nothing; one git cannot read throws, so the job fails.
 */
export async function readShipDeclaration(
  deps: ShipQueueDeps,
  job: JobRecord,
  commit: string,
): Promise<ShipDeclaration | null> {
  const spec = `${commit}:.tree-guard.conf`;
  if ((await git(deps.run, job.primary, ["cat-file", "-e", spec])).exitCode !== 0) return null;
  const conf = await gitOut(deps.run, job.primary, ["show", spec]);
  if (conf === null) throw new Error(`cannot read ${spec} in ${job.primary}`);
  const playbook = (await gitOut(deps.run, job.primary, ["show", `${commit}:playbook.json`])) ?? "";
  return parseShipDeclaration(conf, playbook, ".tree-guard.conf");
}

/** The pull request's own copy of every declared step script, extracted beside the job at its rebased head; the context its steps get. */
export async function prepareStepTree(
  deps: ShipQueueDeps,
  job: JobRecord,
  decl: ShipDeclaration,
  rebase: { readonly onto: string; readonly head: string },
  extra: { readonly dataRoot: string; readonly pr?: number | undefined },
): Promise<
  | { readonly ok: true; readonly ctx: StepJobContext }
  | { readonly ok: false; readonly error: string }
> {
  const stepTree = stepTreePath(deps.root, job.id);
  const extracted = await extractBaseStepTree({
    run: deps.run,
    primary: job.primary,
    baseSha: rebase.head,
    decl,
    destDir: stepTree,
  });
  if (!extracted.ok)
    return { ok: false, error: extracted.error ?? "base step tree extract failed" };
  NodeFS.mkdirSync(NodePath.join(jobDir(deps.root, job.id), "work"), { recursive: true });
  return {
    ok: true,
    ctx: {
      jobId: job.id,
      repo: job.repo,
      primary: job.primary,
      worktree: job.worktree,
      branch: job.branch,
      baseRef: decl.baseRef || `${job.remote}/${job.base_branch}`,
      baseSha: rebase.onto,
      ontoSha: rebase.onto,
      tipSha: rebase.head,
      ghRepo: decl.ghRepo || job.repo,
      queueRoot: deps.root,
      stepTree,
      dataRoot: extra.dataRoot,
      pr: extra.pr,
      // Read now, not from the caller's copy: the house gate records the approval on the job.
      ownerApproved: readJob(deps.root, job.id)?.granted_digest !== undefined,
      worktreeRoot: decl.worktreeRoot || undefined,
    },
  };
}

export function removeStepTree(root: string, id: string): void {
  NodeFS.rmSync(stepTreePath(root, id), { recursive: true, force: true });
  NodeFS.rmSync(`${stepTreePath(root, id)}-head`, { recursive: true, force: true });
}

/**
 * The branch's own step tree: the paths its declaration and the base's name that exist at its
 * tip (a PR may delete or rename one), and the CI command its own declaration runs. Fails only
 * on a real read or extract error.
 */
async function headStepTree(
  deps: ShipQueueDeps,
  job: JobRecord,
  baseDecl: ShipDeclaration,
  head: string,
): Promise<
  | {
      readonly ok: true;
      readonly dir: string;
      readonly paths: ReadonlyArray<string>;
      readonly ciCmd: string;
    }
  | { readonly ok: false; readonly error: string }
> {
  const conf = await gitOut(deps.run, job.worktree, ["show", `${head}:.tree-guard.conf`]);
  const playbook = (await gitOut(deps.run, job.worktree, ["show", `${head}:playbook.json`])) ?? "";
  const headDecl = conf === null ? null : parseShipDeclaration(conf, playbook, ".tree-guard.conf");
  const wanted = [
    ...new Set([...declaredStepPaths(baseDecl), ...(headDecl ? declaredStepPaths(headDecl) : [])]),
  ];
  const listed = await git(deps.run, job.worktree, [
    "ls-tree",
    "--name-only",
    head,
    "--",
    ...wanted,
  ]);
  if (listed.exitCode !== 0) {
    return { ok: false, error: `cannot list the branch's step paths: ${listed.stderr.trim()}` };
  }
  const present = new Set(listed.stdout.split("\n").filter(Boolean));
  const paths = wanted.filter((p) => present.has(p));
  const dir = `${stepTreePath(deps.root, job.id)}-head`;
  const extracted = await extractBaseStepTree({
    run: deps.run,
    primary: job.primary,
    baseSha: head,
    decl: baseDecl,
    destDir: dir,
    paths,
  });
  if (!extracted.ok) return { ok: false, error: extracted.error ?? "the branch's step tree" };
  const ci = headDecl ? headDecl.ci.trim() : baseDecl.ci.trim();
  return { ok: true, dir, paths, ciCmd: ci === "pre-push" ? "" : ci };
}

/**
 * Whether the PR changes a declared step path (step scripts, ship_step_tree dirs, the ship_ci
 * script's dir): its CI then runs twice, base steps then branch steps (`ship_ci_head`).
 */
async function stepPathsChanged(
  deps: ShipQueueDeps,
  job: JobRecord,
  decl: ShipDeclaration,
  rebase: { readonly onto: string; readonly head: string },
): Promise<boolean> {
  const ciScript = scriptOfCommand(decl.ci);
  const ciDir = ciScript ? NodePath.posix.dirname(ciScript) : "";
  const paths = [...declaredStepPaths(decl), ...(ciDir && ciDir !== "." ? [ciDir] : [])];
  if (paths.length === 0) return false;
  const changed = await gitOut(deps.run, job.worktree, [
    "diff",
    "--name-only",
    rebase.onto,
    rebase.head,
    "--",
    ...paths,
  ]);
  return Boolean(changed);
}

/** The declared `ship_install`, which every worktree that runs CI or the merge gate needs first. */
export function declaredInstallSteps(decl: ShipDeclaration): RemoteStep[] {
  const cmdline = decl.install.trim();
  if (!cmdline) return [];
  return [{ name: "ship_install", cmdline, withholdSecrets: true, timeoutMs: INSTALL_TIMEOUT_MS }];
}

/**
 * Runs the declared `ship_body_check`, `ship_install`, and `ship_ci` against the rebased head,
 * install and CI on the host routing picks, then the push's pre-push hook here (the CI of a
 * `ship_ci=pre-push` repo). A head the steps already passed on is not run again (a resumed job).
 */
export async function runDeclaredSteps(
  deps: ShipQueueDeps,
  job: JobRecord,
  rebase: { readonly onto: string; readonly head: string; readonly remoteTip?: string | null },
): Promise<StepsOutcome> {
  const decl = await readShipDeclaration(deps, job, rebase.head);
  if (!decl) return { kind: "pass" };
  const log = (text: string) => appendLog(deps.root, job.id, text);
  // A key no phase runs fails the job: a declared step is never skipped without a word.
  const conf = await gitOut(deps.run, job.primary, ["show", `${rebase.onto}:.tree-guard.conf`]);
  const problems = declarationKeyProblems(conf ?? "");
  if (problems.length > 0) {
    log(`the base's declaration cannot run as declared: ${problems.join("; ")}`);
    return { kind: "fail", reason: `declaration ${problems.join("; ")}` };
  }
  for (const warning of decl.warnings) log(`declaration: ${warning}`);
  const prePush = decl.ci.trim() === "pre-push";
  const ciCmd = prePush ? "" : decl.ci.trim();
  const ciSteps: RemoteStep[] = [
    ...declaredInstallSteps(decl),
    ...(ciCmd
      ? [{ name: "ship_ci", cmdline: ciCmd, withholdSecrets: false, timeoutMs: CI_TIMEOUT_MS }]
      : []),
  ];
  const hook = await planPrePush(deps.run, job, decl, rebase.onto, log);
  if (hook.kind === "fail") return { kind: "fail", reason: hook.reason };
  // A pass counts for the hook only when the hook ran in it (`steps_hook_tip`).
  if (
    job.steps_tip === passKey(rebase) &&
    (hook.kind === "none" || job.steps_hook_tip === passKey(rebase))
  ) {
    log(`declared steps passed on ${rebase.head.slice(0, 12)} already`);
    return { kind: "pass" };
  }
  if (!decl.bodyCheck.trim() && ciSteps.length === 0 && hook.kind === "none") {
    return { kind: "pass" };
  }
  const prepared = await prepareStepTree(deps, job, decl, rebase, {
    dataRoot: process.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "",
  });
  if (!prepared.ok) return { kind: "fail", reason: `steps_extract: ${prepared.error}` };
  let ctx = prepared.ctx;
  // The base's steps must pass (a branch cannot weaken its CI); when the PR changes them, its own
  // steps run after them with the same install and services, and must pass too.
  if (ciCmd && (await stepPathsChanged(deps, job, decl, rebase))) {
    const head = await headStepTree(deps, job, decl, rebase.head);
    if (!head.ok) {
      removeStepTree(deps.root, job.id);
      return { kind: "fail", reason: `steps_extract: ${head.error}` };
    }
    ctx = { ...ctx, headStepTree: head.dir, headStepPaths: head.paths };
    if (head.ciCmd) {
      ciSteps.push({
        name: "ship_ci_head",
        cmdline: head.ciCmd,
        withholdSecrets: false,
        timeoutMs: CI_TIMEOUT_MS,
        tree: "head",
      });
      log(
        "the PR changes its step scripts: ship_ci runs the base's steps, then ship_ci_head the branch's",
      );
    } else {
      log(
        "the PR changes its step scripts and declares no CI step of its own: only the base's run",
      );
    }
  }
  const timings: StepTiming[] = [];
  const waiting = job.ci_wait?.tip === rebase.head;
  if (!waiting) NodeFS.rmSync(ciOutputPath(deps.root, job.id), { force: true });
  try {
    // A job waiting for a CI host passed its body check already; it is not run on every retry.
    if (decl.bodyCheck.trim() && !waiting) {
      const started = Date.now();
      const res = await runLocalStep({
        mode: "stage",
        ctx,
        // The base's body check asks the forge whether the branch already merged.
        forge: true,
        cmdline: decl.bodyCheck.trim(),
        extraArgs: [jobBodyPath(deps.root, job.id)],
        timeoutMs: BODY_TIMEOUT_MS,
        run: deps.run,
      });
      const ms = Date.now() - started;
      timings.push({ name: "ship_body_check", host: "local", exit: res.exitCode, ms });
      updateJob(deps.root, job.id, { steps: [...timings] });
      mark(deps.root, job.id, `STEP name=ship_body_check host=local exit=${res.exitCode} ms=${ms}`);
      if (res.exitCode !== 0) {
        log(failureExcerpt(combinedOutput(res)));
        return { kind: "fail", reason: `ci step=ship_body_check exit=${res.exitCode}` };
      }
    } else if (waiting) {
      timings.push(...(job.steps ?? []));
    }
    // Each step's own output: a pass record is attested only by its own stage's word.
    const stepOutputs = new Map<string, string>();
    const runSteps = async (
      steps: ReadonlyArray<CiStep>,
      remoteAllowed: boolean,
      appendOutput: boolean,
    ): Promise<StepsOutcome | null> => {
      const ci = await runCiSteps({
        deps,
        job,
        decl,
        ctx,
        steps,
        remoteAllowed,
        timings,
        appendOutput,
      });
      if (ci.kind === "pass") for (const [name, out] of ci.outputs) stepOutputs.set(name, out);
      if (ci.kind === "wait") return { kind: "wait" };
      if (ci.kind === "cancelled") return { kind: "fail", reason: "cancelled" };
      if (ci.kind === "fail") {
        if (!ci.failed) return { kind: "fail", reason: ci.reason };
        const output = combinedOutput(ci.failed.res);
        log(failureExcerpt(output));
        const stage = await failureStageSummary({ run: deps.run, decl, ctx, ciOutput: output });
        return { kind: "fail", reason: stage ? `${ci.reason} stage=${stage}` : ci.reason };
      }
      return null;
    };
    // A pass record of this tree and body: the CI does not run again (ship_pass_record=ci).
    const passRef = {
      deps,
      job,
      decl,
      stage: "ci" as const,
      onto: rebase.onto,
      rev: rebase.head,
      bodyFile: jobBodyPath(deps.root, job.id),
    };
    // A record is of the base's steps: a PR that changes them always runs its own as well.
    const reused = ciCmd !== "" && !ctx.headStepTree && (await jobPassReuse(passRef));
    // A pre-push repo's install serves its hook here, so it never leaves this host.
    if (ciSteps.length > 0 && !reused) {
      const stopped = await runSteps(ciSteps, ciCmd !== "", false);
      if (stopped) return stopped;
      const ran = timings.findLast((t) => t.name === "ship_ci");
      const output = stepOutputs.get("ship_ci");
      if (ran && output !== undefined) await jobPassRecord({ ...passRef, host: ran.host, output });
    }
    if (hook.kind === "hook") {
      // Install ran here: the hook judges the pinned commit only, never files install rewrote.
      if (!(await checkoutIsPinned(deps.run, job.worktree, rebase.head))) {
        return { kind: "fail", reason: "checkout_changed_before_hook" };
      }
      const step = await prePushStep({
        run: deps.run,
        job,
        onto: rebase.onto,
        head: rebase.head,
        remoteTip: rebase.remoteTip ?? null,
        stepTree: ctx.stepTree,
        source: hook.source,
        timeoutMs: CI_TIMEOUT_MS,
      });
      if (!step.ok) return { kind: "fail", reason: `steps_extract: ${step.error}` };
      const stopped = await runSteps([step.step], false, ciSteps.length > 0);
      if (stopped) return stopped;
      // The hook judged the checkout: it counts only while that is still the tip the queue pushes.
      if (!(await checkoutIsPinned(deps.run, job.worktree, rebase.head))) {
        return { kind: "fail", reason: "head_moved_during_ci" };
      }
      updateJob(deps.root, job.id, { steps_hook_tip: passKey(rebase) });
    }
    return passed(deps, job, rebase);
  } finally {
    removeStepTree(deps.root, job.id);
  }
}

function passed(
  deps: ShipQueueDeps,
  job: JobRecord,
  rebase: { readonly onto: string; readonly head: string },
): StepsOutcome {
  updateJob(deps.root, job.id, { steps_tip: passKey(rebase) });
  return { kind: "pass" };
}

export type MergeStepOutcome =
  | { readonly kind: "merged"; readonly output: string }
  | { readonly kind: "retry"; readonly exit: number; readonly output: string }
  | { readonly kind: "fail"; readonly exit: number; readonly output: string; readonly why: string };

/**
 * The declared `ship_merge PR`: 0 merged, 75 the base moved (the job lands again from its
 * rebase), 76 transient. Runs the base's copy here with the forge's credentials (as post-merge does).
 */
export async function runMergeStep(
  deps: ShipQueueDeps,
  job: JobRecord,
  decl: ShipDeclaration,
  rebase: { readonly onto: string; readonly head: string },
  pr: number,
): Promise<MergeStepOutcome> {
  const prepared = await prepareStepTree(deps, job, decl, rebase, {
    dataRoot: process.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "",
    pr,
  });
  if (!prepared.ok) return { kind: "fail", exit: 1, output: "", why: prepared.error };
  const reasonFile = NodePath.join(jobDir(deps.root, job.id), "work", "reason");
  NodeFS.rmSync(reasonFile, { force: true });
  try {
    const started = Date.now();
    const res = await runLocalStep({
      mode: "stage",
      ctx: prepared.ctx,
      cmdline: decl.merge.trim(),
      extraArgs: [String(pr)],
      forge: true,
      timeoutMs: MERGE_TIMEOUT_MS,
      run: deps.run,
    });
    const ms = Date.now() - started;
    const steps = [
      ...(job.steps ?? []),
      { name: "ship_merge", host: "local", exit: res.exitCode, ms },
    ];
    updateJob(deps.root, job.id, { steps });
    mark(deps.root, job.id, `STEP name=ship_merge host=local exit=${res.exitCode} ms=${ms}`);
    const output = combinedOutput(res);
    if (res.exitCode === 0) return { kind: "merged", output };
    if (res.exitCode === 75 || res.exitCode === 76)
      return { kind: "retry", exit: res.exitCode, output };
    let why = "";
    try {
      why = NodeFS.readFileSync(reasonFile, "utf8").trim().split("\n")[0] ?? "";
    } catch {
      why = output.split("\n").at(-1) ?? "";
    }
    return { kind: "fail", exit: res.exitCode, output, why };
  } finally {
    removeStepTree(deps.root, job.id);
  }
}
