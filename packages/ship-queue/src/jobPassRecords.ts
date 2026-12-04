// @effect-diagnostics nodeBuiltinImport:off - A job's use of pass records (`ship_pass_record=STAGE`): a recorded pass of the same tree skips the stage; a stage that passes on this host is recorded, as the legacy pass_reuse and pass_record_job did.
import * as NodeOS from "node:os";

import type { ShipDeclaration } from "./declaration.ts";
import { appendLog } from "./jobStore.ts";
import { defaultPassDeps } from "./passCli.ts";
import { passReuse } from "./passFind.ts";
import {
  loadPassHosts,
  passDataRoot,
  passLocalHost,
  passOutboxDir,
  passPull,
  passStoreDir,
  probeThisHost,
} from "./passHosts.ts";
import { passAttested, passReportOf } from "./passOutput.ts";
import { createPassClaim, toStoredPassRecord, writePassRecord } from "./passRecord.ts";
import { passGitOf, type PassRepo } from "./passRepo.ts";
import { passClean, passContext, passGitOut, passStageCommand, passTreeKey } from "./passTree.ts";
import type { PassContext, PassStageName } from "./passTypes.ts";
import type { RemotePassProof } from "./remotePassProof.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

function jobPassContext(deps: ShipQueueDeps, job: JobRecord): PassContext {
  const log = (text: string) => appendLog(deps.root, job.id, text.trimEnd());
  const io = { stdout: log, stderr: log, env: process.env, cwd: job.worktree };
  return { root: deps.root, io, deps, pass: defaultPassDeps(io, deps) };
}

function jobPassRepo(job: JobRecord, decl: ShipDeclaration, onto: string, rev: string): PassRepo {
  return {
    wt: job.worktree,
    primary: job.primary,
    decl,
    baseRef: decl.baseRef,
    baseSha: onto,
    // The queue runs the candidate head's step scripts, so pass reuse binds to rev.
    stepsSha: rev,
    slug: job.repo,
  };
}

/** True when a recorded pass of REV's tree lets STAGE be skipped; the verdict goes to the job log. */
export async function jobPassReuse(input: {
  readonly deps: ShipQueueDeps;
  readonly job: JobRecord;
  readonly decl: ShipDeclaration;
  readonly stage: PassStageName;
  readonly onto: string;
  readonly rev: string;
  readonly bodyFile?: string | undefined;
}): Promise<boolean> {
  if (!input.decl.passStages.includes(input.stage)) return false;
  const ctx = jobPassContext(input.deps, input.job);
  return passReuse(
    ctx,
    ctx.io.stdout,
    jobPassRepo(input.job, input.decl, input.onto, input.rev),
    input.stage,
    input.rev,
    input.bodyFile,
  );
}

/**
 * Records a stage that passed on this host or on a remote CI host that proved its checkout stayed
 * clean at `rev` and reported its probed tool versions before teardown.
 */
export async function jobPassRecord(input: {
  readonly deps: ShipQueueDeps;
  readonly job: JobRecord;
  readonly decl: ShipDeclaration;
  readonly stage: PassStageName;
  readonly onto: string;
  readonly rev: string;
  readonly host: string;
  /** The named stage's own output only (never another step's): its completion word is read there. */
  readonly output: string;
  readonly bodyFile?: string | undefined;
  readonly remoteProof?: RemotePassProof | undefined;
}): Promise<void> {
  const { decl, stage } = input;
  if (!decl.passStages.includes(stage)) return;
  const ctx = jobPassContext(input.deps, input.job);
  const say = (why: string) => ctx.io.stdout(`pass-record ${stage}: not recorded (${why})`);
  const hosts = loadPassHosts(ctx);
  const local = passLocalHost(hosts) || "local";
  const isLocal = input.host === "local" || input.host === local;
  if (!isLocal && !input.remoteProof) {
    say(`the run on ${input.host} did not prove that its checkout was still the commit sent`);
    return;
  }
  if (!passAttested(input.output)) return say("the step did not say 'pass-record: complete'");
  const g = passGitOf(ctx);
  // The record is of the commit the stage ran on: the checkout must still be at it.
  const head = await passGitOut(g, input.job.worktree, ["rev-parse", "HEAD"]);
  if (head !== input.rev) return say("HEAD moved during the run");
  if (isLocal) {
    if (!(await passClean(g, input.job.worktree, decl.passExcludes))) {
      return say("the run left uncommitted files outside the excluded paths");
    }
  } else if (input.remoteProof) {
    if (input.remoteProof.head !== input.rev) return say("HEAD moved during the run");
    if (!input.remoteProof.clean) {
      return say("the run left uncommitted files outside the excluded paths");
    }
  }
  const key = await passTreeKey(g, input.job.worktree, input.rev, decl.passExcludes);
  const context = await passContext(g, {
    primary: input.job.primary,
    stepsSha: input.rev,
    baseSha: input.onto,
    decl,
    stage,
    bodyFile: input.bodyFile,
  });
  if (!key || !context) return say("cannot read the tree or the branch's step scripts");
  const probe = isLocal
    ? await probeThisHost(ctx, hosts, passDataRoot(ctx, hosts, local))
    : input.remoteProof && Object.keys(input.remoteProof.tools).length > 0
      ? { ...input.remoteProof.tools }
      : null;
  if (!probe) {
    return say(isLocal ? "cannot probe this host's tools" : `cannot probe ${input.host}'s tools`);
  }
  const recordHost = isLocal ? local : input.host;
  try {
    const now = ctx.pass.nowEpochSec();
    const claim = createPassClaim({
      tools: probe,
      repo: decl.repo,
      stage,
      tree: key,
      command: passStageCommand(decl, stage),
      context,
      excludes: decl.passExcludes,
      nowEpochSec: now,
      reportText: passReportOf(input.output) || undefined,
    });
    if (isLocal) {
      writePassRecord(passOutboxDir(ctx.root), claim, now);
      await passPull(ctx, hosts, local).catch(() => 0);
    } else {
      const wrote = writePassRecord(
        passStoreDir(ctx.root),
        toStoredPassRecord(claim, recordHost),
        now,
      );
      if (!wrote) {
        say("a newer pass record of this tree is already stored");
        return;
      }
    }
    ctx.io.stdout(
      `pass-record ${stage}: recorded (${recordHost || NodeOS.hostname()}, tree ${key.slice(0, 12)})`,
    );
  } catch {
    say(
      isLocal ? "this host's outbox refused the claim" : "the pass-record store refused the claim",
    );
  }
}
