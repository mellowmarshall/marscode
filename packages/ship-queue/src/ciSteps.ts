// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - A job's install and CI on the host routing picks, timed, with their output kept for the review.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ActiveRouteLease } from "./ciRouter.ts";
import type { CiPlacement } from "./ciPlacement.ts";
import { mintJobDopplerTokens, revokeJobDopplerTokens } from "./ciDopplerTokens.ts";
import { runRemoteCi, type RemoteStep } from "./ciRemote.ts";
import { planCiServices, plannedServiceNames, type CiServicePlan } from "./ciServicesPlan.ts";
import { localServiceShell, startCiServices, stopCiServices } from "./ciServicesRun.ts";
import {
  ensureCiDataPaths,
  judgedStepNames,
  judgeStepOutput,
  judgeThisRun,
} from "./ciStepsPrep.ts";
import type { ShipDeclaration } from "./declaration.ts";
import {
  appendLog,
  cancelRequested,
  isEnded,
  jobBodyPath,
  jobDir,
  listJobIds,
  mark,
  readJob,
  updateJob,
} from "./jobStore.ts";
import { runLocalStep, type StepHook, type StepJobContext } from "./stepRunner.ts";
import type { JobRecord, ProcessResult, ShipQueueDeps, StepTiming } from "./types.ts";

const HEARTBEAT_MS = 60_000;
/** How often a job no CI host can take asks routing again; each ask logs, so its watch stays live. */
const CI_WAIT_RETRY_MS = 60_000;
/** A job no CI host takes within this stops holding its repo's queue. */
const CI_WAIT_LIMIT_MS = 60 * 60_000;

/** Where the playbook challenge reads the job's CI results (`playbook challenge`'s `jobCiOutput`). */
export const ciOutputPath = (root: string, id: string) =>
  NodePath.join(jobDir(root, id), "ci-output.txt");

export type CiStepsOutcome =
  /** `outputs`: each step's own combined output, by step name (its pass record reads only its own). */
  | { readonly kind: "pass"; readonly outputs: ReadonlyMap<string, string> }
  | { readonly kind: "wait" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "fail"; readonly reason: string; readonly failed?: FailedStep | undefined };

/** A declared step; one with a `hook` runs that git hook, on this host only. */
export interface CiStep extends RemoteStep {
  readonly hook?: StepHook | undefined;
}

export interface FailedStep {
  readonly name: string;
  readonly res: ProcessResult;
}

export function combinedOutput(res: ProcessResult): string {
  return `${res.stdout}${res.stderr}`.trimEnd();
}

/** CI hosts other open jobs hold right now, for routing's settle window. */
function activeLeases(root: string, selfId: string): ReadonlyArray<ActiveRouteLease> {
  return listJobIds(root, { open: true }).flatMap((id) => {
    const job = id === selfId ? null : readJob(root, id);
    if (!job?.ci_lease || isEnded(job)) return [];
    const at = Date.parse(job.ci_lease.routed_at);
    if (!Number.isFinite(at)) return [];
    return [
      { jobId: id, host: job.ci_lease.host, routedAtSec: Math.floor(at / 1000), ciDone: false },
    ];
  });
}

/** Only CI secrets and Doppler configs already declared on the base may be sent or minted. */
function secretAuthorizedDecl(
  decl: ShipDeclaration,
  baseDecl: ShipDeclaration | null | undefined,
  log: (text: string) => void,
): ShipDeclaration {
  if (baseDecl === undefined) return decl;
  const allowedSecrets = new Set(baseDecl?.ciSecrets ?? []);
  const allowedDoppler = new Set(baseDecl?.ciDoppler ?? []);
  const ciSecrets = decl.ciSecrets.filter((name) => {
    if (allowedSecrets.has(name)) return true;
    log(`refusing branch-added ship_ci_secret ${name} (not declared on base)`);
    return false;
  });
  const ciDoppler = decl.ciDoppler.filter((pair) => {
    if (allowedDoppler.has(pair)) return true;
    log(`refusing branch-added ship_ci_doppler ${pair} (not declared on base)`);
    return false;
  });
  return { ...decl, ciSecrets, ciDoppler };
}

/** Declared CI secrets this worker holds in its own environment; the rest are said, never invented. */
function declaredSecrets(decl: ShipDeclaration, log: (text: string) => void) {
  const out: Record<string, string> = {};
  for (const name of decl.ciSecrets) {
    // The Doppler login never goes to a CI: the broker mints read tokens for it (ciDopplerTokens).
    if (name === "DOPPLER_TOKEN") continue;
    const value = process.env[name];
    if (value && !/[\r\n\0]/.test(value)) out[name] = value;
    else
      log(
        `UNPROVEN: ci secret ${name}: not in this worker's environment, not sent; the CI runs without it`,
      );
  }
  return out;
}

/** The stage header a services failure prints (the legacy queue's `ci-services` stage). */
const CI_SERVICES_HEADER = "=== ci-services: the services the job's CI starts on its CI host ===";

/**
 * Runs `body` on this host with the job's services up, and stops them after it whatever happens
 * (a failed step, a cancel, a throw). Returns why the services did not start, or null.
 */
async function runLocalSteps(
  services: CiServicePlan | null,
  worktree: string,
  deps: ShipQueueDeps,
  log: (text: string) => void,
  timed: ServiceTiming,
  body: (stepCtx: { readonly ciServiceEnv?: Readonly<Record<string, string>> }) => Promise<void>,
): Promise<string | null> {
  if (!services) {
    await body({});
    return null;
  }
  const shell = localServiceShell(deps.run, worktree);
  try {
    const started = await startCiServices(shell, services, log);
    timed("ci_services_up", started.setupMs, started.kind === "up");
    if (started.kind !== "up") return started.reason;
    await body({ ciServiceEnv: started.env });
    return null;
  } finally {
    const stopped = await stopCiServices(shell, services, log);
    timed("ci_services_down", stopped.teardownMs, stopped.ok);
  }
}

/** Records a services setup or teardown as a timed entry of the job (PLAYBOOK §14.2). */
export type ServiceTiming = (name: string, ms: number, ok: boolean) => void;

/** A step's run with a log line every minute, so a watch never reads a long CI as QUIET. */
async function withHeartbeat<T>(
  log: (text: string) => void,
  label: string,
  run: Promise<T>,
): Promise<T> {
  const started = Date.now();
  const timer = setInterval(() => {
    log(`${label} still running (${Math.round((Date.now() - started) / 1000)}s)`);
  }, HEARTBEAT_MS);
  try {
    return await run;
  } finally {
    clearInterval(timer);
  }
}

async function placeCi(
  deps: ShipQueueDeps,
  job: JobRecord,
  decl: ShipDeclaration,
  remoteAllowed: boolean,
  tip: string | undefined,
  services: ReadonlyArray<string>,
): Promise<CiPlacement | null> {
  const fallback: CiPlacement = {
    kind: "local",
    host: "local",
    dataRoot: process.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "",
    note: "",
  };
  if (!remoteAllowed || !deps.ciPlacer) return fallback;
  const lastTry = job.ci_wait && job.ci_wait.tip === tip ? Date.parse(job.ci_wait.at) : Number.NaN;
  if (Number.isFinite(lastTry) && Date.parse(deps.clock.now()) - lastTry < CI_WAIT_RETRY_MS) {
    return null;
  }
  return deps.ciPlacer({
    jobId: job.id,
    decl,
    services,
    activeLeases: activeLeases(deps.root, job.id),
  });
}

function waitForCiHost(
  deps: ShipQueueDeps,
  job: JobRecord,
  reason: string,
  tip: string | undefined,
  prevSince: string | undefined,
  log: (text: string) => void,
): CiStepsOutcome {
  const now = deps.clock.now();
  const since = prevSince ?? now;
  if (Date.parse(now) - Date.parse(since) >= CI_WAIT_LIMIT_MS) {
    return { kind: "fail", reason: `ci_host_unavailable ${reason}` };
  }
  log(`waiting for a CI host: ${reason}; routing asks again in ${CI_WAIT_RETRY_MS / 1000}s`);
  updateJob(deps.root, job.id, { ci_wait: { reason, at: now, since, tip } });
  return { kind: "wait" };
}

/**
 * Runs `steps` (install, CI, a merge gate) where routing says, falling back to this host when a
 * remote host fails before a step's own result. `remoteAllowed` is false for steps that must run
 * here (a pre-push hook and the install it judges). The output lands in `outputFile`
 * (`ci-output.txt`, for the challenge, by default), after what is there when `appendOutput`.
 */
export async function runCiSteps(input: {
  readonly deps: ShipQueueDeps;
  readonly job: JobRecord;
  readonly decl: ShipDeclaration;
  /** The base commit's declaration: secrets and Doppler pairs not declared there are never minted or sent. */
  readonly baseDecl?: ShipDeclaration | null | undefined;
  readonly ctx: StepJobContext;
  readonly steps: ReadonlyArray<CiStep>;
  readonly remoteAllowed: boolean;
  readonly timings: StepTiming[];
  readonly outputFile?: string | undefined;
  readonly appendOutput?: boolean | undefined;
  /** A recorded or token-less merge gate: no PR body reaches the steps, here or remote. */
  readonly withholdBody?: boolean | undefined;
}): Promise<CiStepsOutcome> {
  const { deps, job, decl, timings } = input;
  const log = (text: string) => appendLog(deps.root, job.id, text);
  // The services the job starts decide routing too: a host without docker never takes it.
  const planned = await planCiServices({
    run: deps.run,
    worktree: input.ctx.worktree,
    tip: input.ctx.tipSha ?? "HEAD",
    // The full `owner/name`, so two owners' repos of one name never share a project prefix.
    repo: decl.ghRepo || input.ctx.ghRepo || input.ctx.repo,
    jobId: job.id,
    decl,
  });
  if (!planned.ok) {
    log(`${CI_SERVICES_HEADER}\n  ${planned.reason}; the CI did not run`);
    return { kind: "fail", reason: `ci_services ${planned.reason}` };
  }
  const services = planned.plan;
  const placement = await placeCi(
    deps,
    job,
    decl,
    input.remoteAllowed,
    input.ctx.tipSha,
    services ? plannedServiceNames(services) : [],
  );
  if (!placement) return { kind: "wait" };
  if (placement.kind === "fail") return { kind: "fail", reason: placement.reason };
  const prevWaitSince = job.ci_wait?.since;
  if (placement.kind === "wait") {
    return waitForCiHost(deps, job, placement.reason, input.ctx.tipSha, prevWaitSince, log);
  }
  const placed =
    placement.kind === "local"
      ? {
          ...input.ctx,
          ...(placement.dataRoot ? { dataRoot: placement.dataRoot } : {}),
          ...(placement.ipcFactor !== undefined ? { hostIpcFactor: placement.ipcFactor } : {}),
        }
      : input.ctx;
  let ctx = {
    ...placed,
    ...(decl.ciEnv ? { ciEnvFile: decl.ciEnv } : {}),
    ...(input.withholdBody ? {} : { bodyFile: jobBodyPath(deps.root, job.id) }),
  };
  if (placement.note) log(placement.note);
  const host = placement.kind === "remote" ? placement.host.name : placement.host;
  const pathsFor = (remote: boolean) =>
    ensureCiDataPaths({
      decl,
      host: {
        name: remote ? host : "local",
        entry: remote && placement.kind === "remote" ? placement.host : undefined,
      },
      localDataRoot: ctx.dataRoot,
      run: deps.run,
      runRemote: deps.runRemote,
      log,
    });
  const pathsMissing = await pathsFor(placement.kind === "remote");
  if (pathsMissing && (pathsMissing.kind === "admin" || placement.kind !== "remote")) {
    return { kind: "fail", reason: pathsMissing.reason };
  }
  // A remote host that gave no verdict on its paths is down for this run: CI runs here.
  if (pathsMissing)
    log(`CI host ${host} unavailable (${pathsMissing.reason}); CI runs on this host`);
  // The step the CI rules judge runs stamped, when the base has adopted them (PLAYBOOK §14).
  const judgedNames = judgedStepNames(decl, input.steps);
  const judgeBase = ctx.ontoSha ?? ctx.baseSha;
  const judged =
    judgedNames.length > 0 &&
    (await judgeThisRun({ run: deps.run, worktree: ctx.worktree, base: judgeBase, log }));
  const steps = input.steps.map((s) =>
    judged && judgedNames.includes(s.name) ? { ...s, stamp: true } : s,
  );
  const secretDecl = secretAuthorizedDecl(decl, input.baseDecl, log);
  const secrets = declaredSecrets(secretDecl, log);
  const doppler = { run: deps.run };
  updateJob(deps.root, job.id, {
    ci_wait: undefined,
    ci_lease: { host, routed_at: new Date().toISOString() },
  });

  const outputs: string[] = [];
  const results = new Map<string, ProcessResult>();
  let failed: FailedStep | null = null;
  const record = (name: string, at: string, res: ProcessResult, ms: number): boolean => {
    results.set(name, res);
    timings.push({ name, host: at, exit: res.exitCode, ms });
    updateJob(deps.root, job.id, { steps: [...timings] });
    mark(deps.root, job.id, `STEP name=${name} host=${at} exit=${res.exitCode} ms=${ms}`);
    outputs.push(
      `=== ${name} (host ${at}, exit ${res.exitCode}, ${(ms / 1000).toFixed(1)}s) ===\n${combinedOutput(res)}\n`,
    );
    if (res.exitCode !== 0) failed = { name, res };
    return res.exitCode === 0;
  };
  const cancelled = () => cancelRequested(deps.root, job.id);
  const serviceTiming =
    (at: string): ServiceTiming =>
    (name, ms, ok) => {
      timings.push({ name, host: at, exit: ok ? 0 : 1, ms });
      updateJob(deps.root, job.id, { steps: [...timings] });
      mark(deps.root, job.id, `STEP name=${name} host=${at} exit=${ok ? 0 : 1} ms=${ms}`);
    };

  try {
    // Minted inside the try whose finally revokes them: a throw after the mint leaks none.
    Object.assign(
      secrets,
      await mintJobDopplerTokens({
        deps: doppler,
        root: deps.root,
        jobId: job.id,
        decl: secretDecl,
        nowMs: Date.now(),
        log,
      }),
    );
    let ranRemote = false;
    if (
      placement.kind === "remote" &&
      placement.host.ssh &&
      !pathsMissing &&
      !steps.some((s) => s.hook)
    ) {
      const remoteHost = placement.host.name;
      const remoteEntry = { ...placement.host, ssh: placement.host.ssh };
      if (deps.ensureRemoteHostCurrent) {
        await withHeartbeat(
          log,
          `syncing MarsCode tools on ${remoteHost}`,
          deps.ensureRemoteHostCurrent({ host: remoteEntry, log }),
        );
      }
      const remote = await withHeartbeat(
        log,
        `CI on ${remoteHost}`,
        runRemoteCi({
          host: remoteEntry,
          decl,
          ctx: { ...ctx, ontoSha: ctx.ontoSha ?? ctx.baseSha, tipSha: ctx.tipSha ?? "" },
          body: input.withholdBody
            ? ""
            : NodeFS.readFileSync(jobBodyPath(deps.root, job.id), "utf8"),
          steps,
          secrets,
          services,
          onServiceTiming: serviceTiming(remoteHost),
          run: deps.run,
          runRemote: deps.runRemote,
          log,
          nowMs: () => Date.now(),
          onStep: (step, res, ms) => record(step.name, remoteHost, res, ms) && !cancelled(),
        }),
      );
      if (remote.kind === "refused") {
        log(`${CI_SERVICES_HEADER}\n  ${remote.detail}; the CI did not run`);
        return { kind: "fail", reason: `ci_services ${remote.detail}` };
      }
      if (remote.kind === "infra") {
        log(`CI host ${remoteHost} unavailable (${remote.detail}); CI runs on this host`);
      } else {
        ranRemote = true;
      }
    }
    if (!ranRemote && placement.kind === "remote") {
      if (deps.ciPlacer) {
        const localCheck = await deps.ciPlacer({
          jobId: job.id,
          decl: { ...decl, ciLocalOnly: true },
          services: services ? plannedServiceNames(services) : [],
          activeLeases: activeLeases(deps.root, job.id),
        });
        if (localCheck.kind === "fail") {
          log(`local fallback refused: ${localCheck.reason}`);
          return { kind: "fail", reason: localCheck.reason };
        }
        if (localCheck.kind === "wait") {
          log(`local fallback unavailable: ${localCheck.reason}`);
          return waitForCiHost(deps, job, localCheck.reason, input.ctx.tipSha, prevWaitSince, log);
        }
        if (localCheck.kind === "local") {
          ctx = {
            ...ctx,
            ...(localCheck.dataRoot ? { dataRoot: localCheck.dataRoot } : {}),
            ...(localCheck.ipcFactor !== undefined ? { hostIpcFactor: localCheck.ipcFactor } : {}),
          };
        }
      }
      const missing = await pathsFor(false);
      if (missing) return { kind: "fail", reason: missing.reason };
    }
    if (!ranRemote) {
      const local = await runLocalSteps(
        services,
        ctx.worktree,
        deps,
        log,
        serviceTiming("local"),
        async (stepCtx) => {
          for (const step of steps) {
            if (cancelled()) break;
            const started = Date.now();
            const res = await withHeartbeat(
              log,
              step.name,
              runLocalStep({
                mode: "ci",
                ctx: { ...ctx, ...stepCtx },
                cmdline: step.cmdline,
                secrets,
                withholdSecrets: step.withholdSecrets,
                hook: step.hook,
                timeoutMs: step.timeoutMs,
                stamp: step.stamp,
                run: deps.run,
              }),
            );
            if (!record(step.name, "local", res, Date.now() - started)) break;
          }
        },
      );
      if (local) {
        log(`${CI_SERVICES_HEADER}\n  ${local}; the CI did not run`);
        return { kind: "fail", reason: `ci_services ${local}` };
      }
    }
    const outputFile = input.outputFile ?? ciOutputPath(deps.root, job.id);
    if (input.appendOutput) NodeFS.appendFileSync(outputFile, outputs.join("\n"), "utf8");
    else NodeFS.writeFileSync(outputFile, outputs.join("\n"), "utf8");
    const failure = failed as FailedStep | null;
    if (failure) {
      return {
        kind: "fail",
        reason: `ci step=${failure.name} exit=${failure.res.exitCode}`,
        failed: failure,
      };
    }
    // Every judged run passes the judge on its own output (both runs of a two-pass CI).
    for (const judgedName of judged ? judgedNames : []) {
      const judgedRes = results.get(judgedName);
      if (!judgedRes || cancelled()) continue;
      log(`ci-run: judging ${judgedName}`);
      const why = await judgeStepOutput({
        run: deps.run,
        jobId: job.id,
        worktree: ctx.worktree,
        base: judgeBase,
        output: `${judgedRes.stdout}${judgedRes.stderr}`,
        log,
      });
      if (why) {
        const which = judgedNames.length > 1 ? ` step=${judgedName}` : "";
        return {
          kind: "fail",
          reason:
            judgedName === "ship_merge_gate" && ctx.pr ? `${why} pr=${ctx.pr}` : `${why}${which}`,
        };
      }
    }
    if (cancelled()) return { kind: "cancelled" };
    const own = new Map([...results].map(([name, res]) => [name, combinedOutput(res)] as const));
    return { kind: "pass", outputs: own };
  } finally {
    await revokeJobDopplerTokens({ deps: doppler, root: deps.root, jobId: job.id, log });
    if (readJob(deps.root, job.id)?.ci_lease) updateJob(deps.root, job.id, { ci_lease: undefined });
  }
}
