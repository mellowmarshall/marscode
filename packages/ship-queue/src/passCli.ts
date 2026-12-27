// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- `ship-queue pass`: pass records by hand (run, enter, query, report, stages, pull, outbox).
import * as NodeOS from "node:os";

import { hostsCommandManifestOverride } from "./ciHosts.ts";
import type { SubcommandIo } from "./cliSubcommands.ts";
import { passFind, passReuse } from "./passFind.ts";
import { runPassEnter } from "./passEnter.ts";
import {
  loadPassHosts,
  manifestName,
  passHostDeclared,
  passLocalHost,
  passOutboxDir,
  passPull,
  passSelfHost,
  passStoreDir,
} from "./passHosts.ts";
import { streamingRunner } from "./passProcess.ts";
import { dumpPassClaims, readPassReport } from "./passRecord.ts";
import { passGitOf, readDefaultDeclaration } from "./passRepo.ts";
import { PASS_USAGE, passLoad, runPassRun } from "./passRun.ts";
import { passReadStages, passTreeKey } from "./passTree.ts";
import { PassRefusal, type PassContext, type PassDeps } from "./passTypes.ts";
import { ciRunIsJudged, judgeCiRun } from "./ciRunJudge.ts";
import { sshRemoteCommandRunner } from "./sshExec.ts";
import type { ShipQueueDeps } from "./types.ts";

/** CI_WAIT_S: a pass run waits this long for the repo's CI turn. */
const TURN_WAIT_MS = 10_800_000;

/** The ports a pass runs on, from the environment the CLI was started with. */
export function defaultPassDeps(io: SubcommandIo, deps: ShipQueueDeps): PassDeps {
  const tickS = Number.parseInt(io.env.SHIP_QUEUE_TICK_S ?? "", 10);
  return {
    hostname: () => NodeOS.hostname(),
    manifestPath: hostsCommandManifestOverride(io.env),
    runRemote: deps.runRemote ?? sshRemoteCommandRunner,
    teeRun: streamingRunner({ out: io.stdout, err: io.stderr }, true),
    execRun: streamingRunner({ out: io.stdout, err: io.stderr }, false),
    tickMs: (Number.isInteger(tickS) && tickS > 0 ? tickS : 10) * 1000,
    turnWaitMs: TURN_WAIT_MS,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    nowEpochSec: () => Math.floor(Date.now() / 1000),
    judgeCiRun: async (input) => {
      const judged = await ciRunIsJudged({
        run: deps.run,
        worktree: input.worktree,
        base: input.baseSha,
      });
      if (judged.line) io.stdout(`  ${judged.line}\n`);
      if (!judged.judged) return { verdict: "unjudged" };
      const verdict = await judgeCiRun({
        run: deps.run,
        runId: input.jobId,
        worktree: input.worktree,
        base: input.baseSha,
        output: input.output,
        effectiveWorkers: input.effectiveWorkers,
      });
      for (const line of verdict.lines) io.stdout(`  ${line}\n`);
      return verdict.ok ? { verdict: "pass" } : { verdict: "fail", reason: verdict.reason };
    },
  };
}

export async function runPassSubcommand(
  root: string,
  args: ReadonlyArray<string>,
  io: SubcommandIo,
  deps: ShipQueueDeps,
): Promise<number> {
  return runPass({ root, io, deps, pass: defaultPassDeps(io, deps) }, args);
}

/** The queue host holds the store: a lookup anywhere else is refused. */
function requireQueueHost(ctx: PassContext): void {
  const hosts = loadPassHosts(ctx);
  const local = passLocalHost(hosts);
  if (passSelfHost(ctx, hosts) !== local) {
    throw new PassRefusal(`the store is on the queue host ${local}: ask there`);
  }
}

async function passQuery(ctx: PassContext, rest: ReadonlyArray<string>): Promise<number> {
  const [stage = "", dir = ctx.io.cwd, body = ""] = rest;
  const loaded = await passLoad(ctx, stage, dir, body);
  try {
    requireQueueHost(ctx);
    const say = (line: string) => ctx.io.stdout(`${line}\n`);
    return (await passReuse(ctx, say, loaded.repo, loaded.stage, "HEAD", loaded.bodyFile)) ? 0 : 1;
  } finally {
    loaded.cleanup();
  }
}

/** What the run that passed STAGE on DIR's HEAD tree reported. */
async function passReport(ctx: PassContext, rest: ReadonlyArray<string>): Promise<number> {
  const [stage = "", dir = ctx.io.cwd] = rest;
  if (stage === "ci")
    throw new PassRefusal("pass report: merge or deploy (a CI's report is its job log)");
  const loaded = await passLoad(ctx, stage, dir, "");
  try {
    requireQueueHost(ctx);
    const { repo } = loaded;
    const key = await passTreeKey(passGitOf(ctx), repo.wt, "HEAD", repo.decl.passExcludes);
    if (!key) throw new PassRefusal("cannot read the file tree of HEAD");
    // Takes a CI host's claim of this tree first.
    await passFind(ctx, repo, loaded.stage, "HEAD", undefined).catch(() => null);
    // A deploy gate that is the merge gate's step has its record, and its report, under merge.
    for (const from of passReadStages(repo.decl, loaded.stage)) {
      const report = readPassReport(passStoreDir(ctx.root), repo.decl.repo, from, key);
      if (report !== null) {
        ctx.io.stdout(report);
        return 0;
      }
    }
    ctx.io.stdout("no report of this tree\n");
    return 1;
  } finally {
    loaded.cleanup();
  }
}

/** The stages that record for DIR's repo, as its default branch declares them (no network). */
async function passStages(ctx: PassContext, dir: string): Promise<number> {
  const found = await readDefaultDeclaration(passGitOf(ctx), dir);
  if (!found) return 1;
  ctx.io.stdout(`${found.decl.passStages.join(" ")}\n`);
  return 0;
}

async function dispatch(ctx: PassContext, args: ReadonlyArray<string>): Promise<number> {
  const [sub = "", ...rest] = args;
  const usage = (): never => {
    throw new PassRefusal(PASS_USAGE);
  };
  switch (sub) {
    case "stages":
      if (rest.length > 1) usage();
      return passStages(ctx, rest[0] ?? ctx.io.cwd);
    case "enter":
      if (rest.length < 3 || rest[1] !== "--") usage();
      return runPassEnter(ctx, rest[0] ?? "", rest.slice(2));
    case "run": {
      if (rest.length < 1 || rest.length > 4) usage();
      const entered = rest[0] === "--entered";
      const [stage = "", dir = ctx.io.cwd, body = ""] = entered ? rest.slice(1) : rest;
      return runPassRun(ctx, entered, stage, dir, body);
    }
    case "query":
      if (rest.length < 1 || rest.length > 3) usage();
      return passQuery(ctx, rest);
    case "report":
      if (rest.length < 1 || rest.length > 2) usage();
      return passReport(ctx, rest);
    case "pull": {
      if (rest.length > 1) usage();
      const hosts = loadPassHosts(ctx);
      const only = rest[0];
      if (only && !passHostDeclared(hosts, only)) {
        throw new PassRefusal(`${only} is not a CI host in ${manifestName(hosts)}`);
      }
      ctx.io.stdout(`pass-record: ${await passPull(ctx, hosts, only)} claim(s) taken\n`);
      return 0;
    }
    case "outbox":
      if (rest.length > 0) usage();
      for (const line of dumpPassClaims(passOutboxDir(ctx.root), ctx.pass.nowEpochSec())) {
        ctx.io.stdout(`${line}\n`);
      }
      ctx.io.stdout("END\n");
      return 0;
    default:
      return usage();
  }
}

/** Every pass form; a refusal is one `ship-queue: ...` line on stderr and exit 1. */
export async function runPass(ctx: PassContext, args: ReadonlyArray<string>): Promise<number> {
  try {
    return await dispatch(ctx, args);
  } catch (err) {
    if (!(err instanceof PassRefusal)) throw err;
    ctx.io.stderr(`ship-queue: ${err.message}\n`);
    return 1;
  }
}
