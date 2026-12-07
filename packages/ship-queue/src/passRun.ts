// @effect-diagnostics nodeBuiltinImport:off - `ship-queue pass run`: the declared step by hand, as a job's step on this host, recorded as a claim in this host's outbox.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { passCiBodyFile } from "./passCiBody.ts";
import {
  askQueueHostToPull,
  askQueueHostToSyncExceptions,
  loadPassHosts,
  manifestName,
  passDataRoot,
  passLocalHost,
  passOutboxDir,
  passPull,
  passSelfHost,
  probeThisHost,
} from "./passHosts.ts";
import { passAttested, passReportOf } from "./passOutput.ts";
import { recordPassedCiObservedDeps } from "./ciExecveCapture.ts";
import { canonicalObservedRepoKey } from "./ciObservedDeps.ts";
import { planCiServices } from "./ciServicesPlan.ts";
import { localServiceShell, startCiServices, stopCiServices } from "./ciServicesRun.ts";
import { resolveJobDynamicCiTools } from "./ciStepsPrep.ts";
import { createPassClaim, writePassRecord } from "./passRecord.ts";
import { loadPassRepo, passGitOf, type PassRepo } from "./passRepo.ts";
import {
  passClean,
  passContext,
  passGit,
  passGitOut,
  passStageCommand,
  passTreeKey,
} from "./passTree.ts";
import { markPassRun, withPassTurn } from "./passTurn.ts";
import { PassRefusal, isPassStage, type PassContext, type PassStageName } from "./passTypes.ts";
import { extractBaseStepTree } from "./declarationValidation.ts";
import { runLocalStep, type StepJobContext, type StepMode } from "./stepRunner.ts";
import type { ProcessRunner } from "./types.ts";

/** The ref a run's base is pinned at, as a job's is (ci_base_pin_ref). */
const PIN_NS = "refs/ship-queue/base";
export const PASS_USAGE =
  "usage: pass run STAGE [DIR] | pass query STAGE [DIR] (ci: DIR BODYFILE) | pass report merge|deploy [DIR] | pass enter STAGE -- STEP ARGS... | pass pull [HOST] | pass outbox | pass stages [DIR] (STAGE: ci, merge or deploy)";

/** DIR's repo and STAGE, ready for a hand run or a query; `cleanup` removes its scratch. */
export interface PassLoaded {
  readonly stage: PassStageName;
  readonly repo: PassRepo;
  readonly tmp: string;
  /** For ci: the body a job's CI would read (BODYFILE with the commits' intent blocks). */
  readonly bodyFile: string | undefined;
  readonly cleanup: () => void;
}

/** Loads STAGE of DIR's repo; refuses with the reason when it does not record STAGE. */
export async function passLoad(
  ctx: PassContext,
  stage: string,
  dir: string,
  bodyArg: string,
  options: PassRunOptions = {},
): Promise<PassLoaded> {
  if (!isPassStage(stage)) throw new PassRefusal(PASS_USAGE);
  const g = passGitOf(ctx);
  const wt = await passGitOut(g, NodePath.resolve(ctx.io.cwd, dir), [
    "rev-parse",
    "--show-toplevel",
  ]);
  if (!wt) throw new PassRefusal(`${dir} is not a git checkout`);
  const repo = await loadPassRepo(ctx, wt);
  for (const warning of repo.decl.warnings) ctx.io.stderr(`${warning}\n`);
  if (!repo.decl.passStages.includes(stage) && !options.gateOnly) {
    throw new PassRefusal(
      `${repo.decl.repo} does not record a pass of ${stage}: ${repo.baseRef} declares no usable ship_pass_record=${stage} (see the warnings above, if any)`,
    );
  }
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ship-queue-pass-run."));
  const cleanup = () => NodeFS.rmSync(tmp, { recursive: true, force: true });
  try {
    const bodyFile = await passCiBodyFile(ctx, repo, stage, bodyArg, tmp);
    return { stage, repo, tmp, bodyFile, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * `gateOnly`: the deploy gate of `ship-queue deploy`, run with the same readiness, turn and
 * environment whether or not the repo records its pass; it records only when it does.
 */
export interface PassRunOptions {
  readonly gateOnly?: boolean | undefined;
}

/** STAGE of DIR can be run and recorded now on this host; refuses with the reason when not. */
export async function passRunReady(
  ctx: PassContext,
  stage: string,
  dir: string,
  bodyArg: string,
  options: PassRunOptions = {},
): Promise<PassLoaded & { readonly self: string }> {
  const loaded = await passLoad(ctx, stage, dir, bodyArg, options);
  try {
    const hosts = loadPassHosts(ctx);
    const self = passSelfHost(ctx, hosts);
    if (!self) {
      throw new PassRefusal(
        `this host (${ctx.pass.hostname()}) is not a CI host in ${manifestName(hosts)}: the queue accepts no record from it`,
      );
    }
    const { repo } = loaded;
    const g = passGitOf(ctx);
    if (
      (await passGit(g, repo.wt, ["merge-base", "--is-ancestor", repo.baseSha, "HEAD"]))
        .exitCode !== 0
    ) {
      throw new PassRefusal(
        `HEAD does not contain ${repo.baseRef} (${repo.baseSha.slice(0, 12)}): rebase first. The queue rebases the job, so a record of this tree would never match`,
      );
    }
    if (!(await passClean(g, repo.wt, repo.decl.passExcludes))) {
      throw new PassRefusal(
        `${repo.wt} has uncommitted files outside the excluded paths: a record is of a commit's tree. Commit or remove them first`,
      );
    }
    return { ...loaded, self };
  } catch (err) {
    loaded.cleanup();
    throw err;
  }
}

/**
 * `pass run [--entered] STAGE [DIR] (ci: DIR BODYFILE)`. ENTERED: the run a step's own first
 * line became; its exit status is the step's, recorded or not.
 */
export async function runPassRun(
  ctx: PassContext,
  entered: boolean,
  stage: string,
  dir: string,
  bodyArg: string,
  options: PassRunOptions = {},
): Promise<number> {
  const ready = await passRunReady(ctx, stage, dir, bodyArg, options);
  try {
    return await withPassTurn(ctx, ready.stage, ready.repo.slug, () =>
      runPassStep(ctx, ready, entered),
    );
  } finally {
    ready.cleanup();
  }
}

/** The step's runner with the pass run's own names over the step's environment. */
function withNames(run: ProcessRunner, names: Readonly<Record<string, string>>): ProcessRunner {
  return (input) => run({ ...input, env: { ...input.env, ...names } });
}

/**
 * The run itself, holding the repo's CI turn: the install step, then the declared step, from the
 * base's step scripts, with the names, the PATH and the tokens (none) a job's step here gets.
 */
async function runPassStep(
  ctx: PassContext,
  ready: PassLoaded & { readonly self: string },
  entered: boolean,
): Promise<number> {
  const { stage, repo, tmp, self } = ready;
  const { decl } = repo;
  const g = passGitOf(ctx);
  const say = (line: string) => ctx.io.stderr(`ship-queue: ${line}\n`);
  // The wait for the turn can be long, and a job of this checkout may have run in it.
  if (
    !NodeFS.existsSync(repo.wt) ||
    (await passGit(g, repo.wt, ["merge-base", "--is-ancestor", repo.baseSha, "HEAD"])).exitCode !==
      0 ||
    !(await passClean(g, repo.wt, decl.passExcludes))
  ) {
    say(
      `${repo.wt} changed while this run waited for the CI turn (gone, not clean, or without the base): nothing ran`,
    );
    return 1;
  }
  const head = await passGitOut(g, repo.wt, ["rev-parse", "HEAD"]);
  const key = head ? await passTreeKey(g, repo.wt, head, decl.passExcludes) : null;
  const context = await passContext(g, {
    primary: repo.primary,
    stepsSha: repo.stepsSha,
    baseSha: repo.baseSha,
    decl,
    stage,
    bodyFile: ready.bodyFile,
  });
  if (!head || !key || !context) {
    say("cannot read the file tree of HEAD, the base's step scripts or the PR body");
    return 1;
  }
  const hosts = loadPassHosts(ctx);
  const queueHost = passLocalHost(hosts);
  const pinRef = `${PIN_NS}/pass-run-${ctx.deps.self.pid}`;
  const unmark = markPassRun(ctx.root, ctx.deps.self);
  // The declared services, up for the install and the step as a job's CI has them; always stopped.
  let stopServices: (() => Promise<void>) | null = null;
  try {
    const stepTree = NodePath.join(tmp, "base");
    const extracted = await extractBaseStepTree({
      run: ctx.deps.run,
      primary: repo.primary,
      baseSha: repo.stepsSha,
      decl,
      destDir: stepTree,
    });
    if (!extracted.ok) {
      say(`cannot extract the steps of ${repo.baseRef}`);
      return 1;
    }
    if ((await passGit(g, repo.wt, ["update-ref", pinRef, repo.baseSha])).exitCode !== 0) return 1;
    // An empty Doppler login, as a job's step gets: never the host's own.
    const dopplerDir = NodePath.join(tmp, "doppler-config");
    NodeFS.mkdirSync(dopplerDir, { recursive: true });
    // This host's own data root.
    const dataRoot = passDataRoot(ctx, hosts, self);
    const probe = await probeThisHost(ctx, hosts, dataRoot);
    if (!probe) {
      say("cannot probe this host's tools");
      return 1;
    }
    if (queueHost && self !== queueHost) {
      const excSync = await askQueueHostToSyncExceptions(ctx, queueHost, self);
      if (excSync.kind === "refused") {
        ctx.io.stderr(
          `pass-record ${stage}: not recorded (exceptions sync refused: ${excSync.detail})\n`,
        );
        return 1;
      }
      if (excSync.kind === "unreachable") {
        ctx.io.stderr(
          `pass-record ${stage}: ${queueHost} could not sync exceptions.json from here (${excSync.detail}); using this host's current copy\n`,
        );
      }
    }
    const branch = (await passGitOut(g, repo.wt, ["rev-parse", "--abbrev-ref", "HEAD"])) ?? "";
    let stepCtx: StepJobContext = {
      jobId: "pass-run",
      repo: repo.slug,
      primary: repo.primary,
      worktree: repo.wt,
      branch,
      baseRef: pinRef,
      baseSha: repo.baseSha,
      ontoSha: repo.baseSha,
      tipSha: head,
      ghRepo: decl.ghRepo,
      queueRoot: ctx.root,
      stepTree,
      dataRoot,
      worktreeRoot: decl.worktreeRoot || undefined,
      ciEnvFile: decl.ciEnv || undefined,
    };
    if (stage !== "deploy") {
      const dynamicTools = await resolveJobDynamicCiTools({
        decl,
        stepTree,
        worktree: repo.wt,
        baseRef: repo.baseSha,
        run: ctx.deps.run,
        log: (line) => ctx.io.stderr(`ship-queue: ${line}\n`),
      });
      if (!dynamicTools.ok) {
        ctx.io.stderr(`pass-record ${stage}: not recorded (${dynamicTools.reason})\n`);
        return 1;
      }
      const planned = await planCiServices({
        run: ctx.deps.run,
        worktree: repo.wt,
        tip: head ?? "HEAD",
        repo: repo.slug,
        jobId: `p${ctx.deps.self.pid}`,
        decl,
      });
      if (!planned.ok) {
        ctx.io.stderr(`pass-record ${stage}: not recorded (${planned.reason})\n`);
        return 1;
      }
      if (planned.plan) {
        const plan = planned.plan;
        const shell = localServiceShell(ctx.deps.run, repo.wt, ctx.io.env);
        const say = (line: string) => ctx.io.stderr(`ship-queue: ${line}\n`);
        stopServices = async () => {
          await stopCiServices(shell, plan, say);
        };
        const started = await startCiServices(shell, plan, say);
        if (started.kind !== "up") {
          ctx.io.stderr(`pass-record ${stage}: not recorded (${started.reason})\n`);
          return 1;
        }
        stepCtx = { ...stepCtx, ciServiceEnv: started.env };
      }
    }
    // ci and the merge gate run as the CI does; the deploy gate as a plain step.
    const mode: StepMode = stage === "deploy" ? "plain" : "ci";
    const names: Record<string, string> = { DOPPLER_CONFIG_DIR: dopplerDir };
    if (stage === "ci" && ready.bodyFile) names.SHIP_QUEUE_BODYFILE = ready.bodyFile;
    // A run whose record lets the queue skip the CI is judged as the queue's own CI run is (PLAYBOOK §14):
    // every ci run, and a merge run of a repo that has no CI step. Its output is stamped for the judge.
    const judged = stage === "ci" || (stage === "merge" && !decl.ci.trim());
    const ciTraceFile = stage === "ci" ? NodePath.join(tmp, "execve-ci.trace") : undefined;
    const step = (cmdline: string, run: ProcessRunner, stamp = false, traceFile?: string) =>
      runLocalStep({
        stamp,
        mode,
        ctx: stepCtx,
        cmdline,
        baseEnv: ctx.io.env,
        homeDir: ctx.io.env.HOME,
        withholdSecrets: true,
        traceFile,
        run: withNames(run, names),
      });
    if (decl.install.trim() && stage !== "deploy") {
      const installed = await step(decl.install.trim(), ctx.pass.execRun);
      if (installed.exitCode !== 0) {
        ctx.io.stdout(`pass-record ${stage}: not recorded (the install step failed)\n`);
        return 1;
      }
    }
    const command = passStageCommand(decl, stage);
    const res = await step(
      command.trim(),
      ctx.pass.teeRun,
      judged && Boolean(ctx.pass.judgeCiRun),
      ciTraceFile,
    );
    const output = res.stdout + res.stderr;
    let rc = res.exitCode;
    let why = "";
    if (rc !== 0) {
      why = `the run failed, exit ${rc}`;
    } else if (judged && ctx.pass.judgeCiRun) {
      const verdict = await ctx.pass.judgeCiRun({
        jobId: `pass-run-${ctx.deps.self.pid}`,
        worktree: repo.wt,
        baseSha: repo.baseSha,
        pinRef,
        output,
      });
      if (verdict.verdict === "fail") {
        why = `the run failed the CI rules: ${verdict.reason} (PLAYBOOK §14)`;
      }
    }
    if (!why && !decl.passStages.includes(stage)) {
      // A deploy gate of a repo that records no pass of it: it ran, and nothing is recorded.
      return rc;
    }
    if (!why) {
      if (!passAttested(output)) why = "the step did not say 'pass-record: complete'";
      else if ((await passGitOut(g, repo.wt, ["rev-parse", "HEAD"])) !== head) {
        why = "HEAD moved during the run";
      } else if (!(await passClean(g, repo.wt, decl.passExcludes))) {
        why = "the run left uncommitted files outside the excluded paths";
      } else {
        try {
          const now = ctx.pass.nowEpochSec();
          const claim = createPassClaim({
            tools: probe,
            repo: decl.repo,
            stage,
            tree: key,
            command,
            context,
            excludes: decl.passExcludes,
            nowEpochSec: now,
            reportText: passReportOf(output) || undefined,
          });
          writePassRecord(passOutboxDir(ctx.root), claim, now);
        } catch {
          why = "this host's outbox refused the claim";
        }
      }
    }
    if (why) {
      ctx.io.stderr(`pass-record ${stage}: not recorded (${why})\n`);
      if (rc === 0 && !entered) rc = 1;
      return rc;
    }
    if (ciTraceFile) {
      await recordPassedCiObservedDeps({
        queueRoot: ctx.root,
        repo: canonicalObservedRepoKey(decl, repo.slug),
        worktree: repo.wt,
        localTraceFiles: [ciTraceFile],
      });
    }
    // The queue host takes the claim now when it can be asked; else at its next lookup.
    if (self === queueHost) {
      await passPull(ctx, hosts, self).catch(() => 0);
    } else if (!(await askQueueHostToPull(ctx, queueHost, self))) {
      ctx.io.stdout(
        `pass-record ${stage}: ${queueHost} could not be asked from here; it reads this host's claim at its next lookup\n`,
      );
    }
    ctx.io.stdout(`pass-record ${stage}: recorded (${self}, tree ${key.slice(0, 12)})\n`);
    return 0;
  } finally {
    if (stopServices) await stopServices();
    unmark();
    await passGit(g, repo.wt, ["update-ref", "-d", pinRef]).catch(() => null);
  }
}
