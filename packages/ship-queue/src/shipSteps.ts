// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Runs a repo's declared body check, install, and CI before its merge, timing each step.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { evaluatePlaybookDeclarationApproval } from "@t3tools/playbook/checks";

import { ciOutputPath, combinedOutput, runCiSteps, type CiStep } from "./ciSteps.ts";
import type { RemoteStep } from "./ciRemote.ts";
import { parseShipDeclaration, type ShipDeclaration } from "./declaration.ts";
import { readShipConfAtCommitStrict } from "./declarationFile.ts";
import { declarationKeyProblems } from "./declarationKeys.ts";
import { extractBaseStepTree } from "./declarationValidation.ts";
import { failureExcerpt } from "./failureExcerpt.ts";
import { failureStageSummary } from "./failureSummary.ts";
import { recordJobCiPass, reuseJobCiPass } from "./jobCiReuse.ts";
import { jobPassRecord, jobPassReuse } from "./jobPassRecords.ts";
import { checkoutIsPinned, gitOut, passKey } from "./gitQueries.ts";
import { composeCiBody } from "./passCiBody.ts";
import { proofObservations } from "./proofObservations.ts";
import { planPrePush, prePushStep } from "./prePushCi.ts";
import type { RemotePassProof } from "./remotePassProof.ts";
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

async function readShipDeclarationWithText(
  deps: ShipQueueDeps,
  job: JobRecord,
  commit: string,
): Promise<{ readonly decl: ShipDeclaration; readonly confText: string } | null> {
  const conf = await readShipConfAtCommitStrict(deps.run, job.primary, commit);
  if (conf === null) return null;
  const playbook = (await gitOut(deps.run, job.primary, ["show", `${commit}:playbook.json`])) ?? "";
  return {
    decl: parseShipDeclaration(conf.text, playbook, conf.file),
    confText: conf.text,
  };
}

/**
 * The declaration at COMMIT, the pull request's own rebased head: a change ships by the steps it
 * carries, so a change to the steps proves itself in its own CI. A commit with no declaration
 * declares nothing; one git cannot read throws, so the job fails.
 */
export async function readShipDeclaration(
  deps: ShipQueueDeps,
  job: JobRecord,
  commit: string,
): Promise<ShipDeclaration | null> {
  const loaded = await readShipDeclarationWithText(deps, job, commit);
  return loaded ? loaded.decl : null;
}

const OPEN_ISSUE_NUM_RE = /#(\d+)\b/g;
/** Worker-local cache keyed by `jobId:playbookBlobSha`; never read from agent-writable `job.json`. */
const verifiedOpenIssuesCache = new Map<string, ReadonlyArray<string>>();
const MAX_VERIFIED_ISSUES_CACHE = 64;

async function collectVerifiedOpenIssues(
  deps: ShipQueueDeps,
  job: JobRecord,
  ghRepo: string,
  rebase: { readonly onto: string; readonly head: string },
): Promise<ReadonlyArray<string>> {
  const diff = await gitOut(deps.run, job.worktree, [
    "diff",
    "--name-only",
    `${rebase.onto}..${rebase.head}`,
    "--",
    "playbook.json",
  ]);
  if (!diff?.trim()) return [];
  const blobSha =
    (await gitOut(deps.run, job.worktree, ["rev-parse", `${rebase.head}:playbook.json`]))?.trim() ??
    rebase.head;
  const cacheKey = `${job.id}:${ghRepo.toLowerCase()}:${blobSha}`;
  const cached = verifiedOpenIssuesCache.get(cacheKey);
  if (cached !== undefined) return cached;
  try {
    const decision = await evaluatePlaybookDeclarationApproval({
      root: job.worktree,
      baseRef: rebase.onto,
      tipSha: rebase.head,
      ownRepo: ghRepo,
      signal: AbortSignal.timeout(10_000),
    });
    const repoLower = ghRepo.trim().toLowerCase();
    const refs = new Set<string>();
    for (const item of decision.accepted ?? []) {
      for (const match of item.matchAll(OPEN_ISSUE_NUM_RE)) {
        const n = Number.parseInt(match[1] ?? "", 10);
        if (Number.isInteger(n) && n > 0 && repoLower.includes("/")) {
          refs.add(`${repoLower}#${n}`);
        }
      }
    }
    const verified = [...refs].toSorted();
    if (verifiedOpenIssuesCache.size >= MAX_VERIFIED_ISSUES_CACHE) {
      const oldest = verifiedOpenIssuesCache.keys().next().value;
      if (oldest !== undefined) verifiedOpenIssuesCache.delete(oldest);
    }
    verifiedOpenIssuesCache.set(cacheKey, verified);
    return verified;
  } catch {
    return [];
  }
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
  const freshJob = readJob(deps.root, job.id);
  const ghRepo = decl.ghRepo || job.repo;
  const verifiedOpenIssues = await collectVerifiedOpenIssues(deps, job, ghRepo, rebase);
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
      ghRepo,
      queueRoot: deps.root,
      stepTree,
      dataRoot: extra.dataRoot,
      pr: extra.pr,
      // Read now, not from the caller's copy: OSV waivers never set `granted_digest`.
      ownerApproved: freshJob?.granted_digest !== undefined,
      approvedGates: freshJob?.granted_gates,
      verifiedOpenIssues,
      worktreeRoot: decl.worktreeRoot || undefined,
    },
  };
}

export function removeStepTree(root: string, id: string): void {
  NodeFS.rmSync(stepTreePath(root, id), { recursive: true, force: true });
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
  const loaded = await readShipDeclarationWithText(deps, job, rebase.head);
  if (!loaded) return { kind: "pass" };
  const { decl, confText } = loaded;
  const baseDecl = await readShipDeclaration(deps, job, rebase.onto);
  const log = (text: string) => appendLog(deps.root, job.id, text);
  // A key no phase runs fails the job: a declared step is never skipped without a word.
  const problems = declarationKeyProblems(confText);
  if (problems.length > 0) {
    log(`the declaration cannot run as declared: ${problems.join("; ")}`);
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
  const runBodyCheck = Boolean(decl.bodyCheck.trim()) && !job.auto_deps;
  if (!runBodyCheck && ciSteps.length === 0 && hook.kind === "none") {
    return { kind: "pass" };
  }
  const prepared = await prepareStepTree(deps, job, decl, rebase, {
    dataRoot: process.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "",
  });
  if (!prepared.ok) return { kind: "fail", reason: `steps_extract: ${prepared.error}` };
  const ctx = prepared.ctx;
  const timings: StepTiming[] = [];
  const waiting = job.ci_wait?.tip === rebase.head;
  if (!waiting) {
    NodeFS.rmSync(ciOutputPath(deps.root, job.id), { force: true });
    if (job.proof_run) updateJob(deps.root, job.id, { proof_run: undefined });
  }
  try {
    // A job waiting for a CI host passed its body check already; it is not run on every retry.
    if (runBodyCheck && !waiting) {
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
    const rawBodyPath = jobBodyPath(deps.root, job.id);
    let ciBodyFile = rawBodyPath;
    if (NodeFS.existsSync(rawBodyPath)) {
      const composed = await composeCiBody(
        { run: deps.run, env: process.env },
        {
          body: NodeFS.readFileSync(rawBodyPath, "utf8"),
          worktree: job.worktree,
          base: rebase.onto,
          tip: rebase.head,
        },
      );
      if (composed !== null) {
        ciBodyFile = NodePath.join(jobDir(deps.root, job.id), "ci-body.md");
        NodeFS.writeFileSync(ciBodyFile, composed, "utf8");
      }
    }
    const stepOutputs = new Map<string, string>();
    let remoteProof: RemotePassProof | undefined;
    let ranRemote = false;
    let allDeclaredSecretsSent = true;
    const runSteps = async (
      steps: ReadonlyArray<CiStep>,
      remoteAllowed: boolean,
      appendOutput: boolean,
    ): Promise<StepsOutcome | null> => {
      const ci = await runCiSteps({
        deps,
        job,
        decl,
        baseDecl,
        ctx,
        steps,
        remoteAllowed,
        timings,
        appendOutput,
        bodyFile: ciBodyFile,
      });
      if (ci.kind === "pass") {
        for (const [name, out] of ci.outputs) stepOutputs.set(name, out);
        remoteProof = ci.remotePassProof;
        ranRemote = Boolean(ci.ranRemote);
        allDeclaredSecretsSent = ci.allDeclaredSecretsSent !== false;
      }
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
    const passRef = {
      deps,
      job,
      decl,
      stage: "ci" as const,
      onto: rebase.onto,
      rev: rebase.head,
      bodyFile: ciBodyFile,
    };
    const usesPassRecord = decl.passStages.includes("ci");
    const outputFile = ciOutputPath(deps.root, job.id);
    const reused =
      ciCmd !== "" &&
      (usesPassRecord
        ? await jobPassReuse(passRef)
        : await reuseJobCiPass({
            deps,
            job,
            decl,
            ctx,
            onto: rebase.onto,
            rev: rebase.head,
            bodyFile: passRef.bodyFile,
            outputFile,
          }));
    if (ciSteps.length > 0 && !reused) {
      const stopped = await runSteps(ciSteps, ciCmd !== "", false);
      if (stopped) return stopped;
      const ran = timings.findLast((t) => t.name === "ship_ci");
      const output = stepOutputs.get("ship_ci");
      if (ran && output !== undefined) {
        if (usesPassRecord) {
          await jobPassRecord({ ...passRef, host: ran.host, output, remoteProof });
        } else {
          await recordJobCiPass({
            deps,
            job,
            decl,
            ctx,
            onto: rebase.onto,
            rev: rebase.head,
            bodyFile: passRef.bodyFile,
            outputFile,
            host: ran.host,
            ranRemote,
            output,
            remoteProof,
            allDeclaredSecretsSent,
          });
        }
      }
    }
    const observations = proofObservations(stepOutputs.get("ship_ci") ?? "");
    if (observations.length || reused) {
      updateJob(deps.root, job.id, {
        proof_run: {
          head: rebase.head,
          base: rebase.onto,
          source: reused ? "reused" : "fresh",
          observations,
        },
      });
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
