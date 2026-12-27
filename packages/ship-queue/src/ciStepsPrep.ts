import { shellSingleQuote } from "@t3tools/ssh/command";

import type { CiHostEntry, CiHostsManifest } from "./ciHosts.ts";
import { dataPathsScript, readDataPathsResult } from "./ciDataPaths.ts";
import { evaluateJobCiNeeds } from "./ciNeeds.ts";
import { trackedCatalogToolchain } from "./ciPathConfinement.ts";
import type { ActiveRouteLease } from "./ciRouter.ts";
import { ciRunIsJudged, judgeCiRun } from "./ciRunJudge.ts";
import type { CiServicePlan } from "./ciServicesPlan.ts";
import { localServiceShell, startCiServices, stopCiServices } from "./ciServicesRun.ts";
import type { ShipDeclaration } from "./declaration.ts";
import { isEnded, listJobIds, readJob } from "./jobStore.ts";
import type { RemoteCommandRunner } from "./sshExec.ts";
import { sshRemoteCommandRunner } from "./sshExec.ts";
import { buildToolchainShellSetup, formatDataRootShell } from "./toolchainEnv.ts";
import type { ProcessResult, ProcessRunner, ShipQueueDeps } from "./types.ts";

/** Evaluates `ship_ci_needs` when declared, returning extra tool specs for host routing. */
export async function resolveJobDynamicCiTools(input: {
  readonly decl: ShipDeclaration;
  readonly stepTree: string;
  readonly worktree: string;
  readonly baseRef: string;
  readonly run: ProcessRunner;
  readonly log: (text: string) => void;
}): Promise<
  | { readonly ok: true; readonly toolSpecs: ReadonlyArray<string> }
  | { readonly ok: false; readonly reason: string }
> {
  if (!input.decl.ciNeeds) return { ok: true, toolSpecs: [] };
  const manifest: CiHostsManifest = {
    schema: 1,
    hosts: [],
    toolchain: trackedCatalogToolchain(),
  };
  const evaluated = await evaluateJobCiNeeds({
    decl: input.decl,
    manifest,
    stepTree: input.stepTree,
    worktree: input.worktree,
    baseRef: input.baseRef,
    run: input.run,
  });
  if (!evaluated.ok) return evaluated;
  if (evaluated.settings.length > 0) {
    input.log(
      `ship_ci_needs settings=${evaluated.settings.join(",")} tools=${evaluated.toolSpecs.join(",")}`,
    );
  }
  return { ok: true, toolSpecs: evaluated.toolSpecs };
}

/**
 * Makes the declared `ship_ci_path` directories on the host. Null when they are there; `admin`
 * when only an admin can make one (the job fails); `infra` when the host gave no verdict.
 */
export async function ensureCiDataPaths(input: {
  readonly decl: ShipDeclaration;
  readonly host: { readonly name: string; readonly entry?: CiHostEntry | undefined };
  readonly localDataRoot: string;
  readonly run: ProcessRunner;
  readonly runRemote?: RemoteCommandRunner | undefined;
  readonly log: (text: string) => void;
}): Promise<{ readonly kind: "admin" | "infra"; readonly reason: string } | null> {
  const paths = input.decl.ciPaths;
  if (paths.length === 0) return null;
  let res: ProcessResult;
  const entry = input.host.entry;
  if (entry?.ssh) {
    let rootShell: string;
    try {
      rootShell = formatDataRootShell(entry.data_root);
    } catch (err) {
      return {
        kind: "infra",
        reason: `ci_host_missing_path host=${entry.name} path=unprobed (${String(err)})`,
      };
    }
    const setup = buildToolchainShellSetup({ dataRootShell: rootShell });
    res = await (input.runRemote ?? sshRemoteCommandRunner)(
      entry.ssh,
      `${setup}\n${dataPathsScript(`"${rootShell}"`, paths)}`,
      { timeoutMs: 120_000 },
    ).catch((err: unknown) => ({ exitCode: 255, stdout: "", stderr: String(err) }));
  } else {
    if (!input.localDataRoot) {
      return {
        kind: "admin",
        reason: `ci_host_missing_path host=${input.host.name} path=${paths[0]} (this host has no data root: SHIP_QUEUE_DATA_ROOT)`,
      };
    }
    res = await input.run({
      command: "bash",
      args: ["-c", dataPathsScript(shellSingleQuote(input.localDataRoot), paths)],
      cwd: "/",
    });
  }
  const verdict = readDataPathsResult(input.host.name, paths, res);
  for (const line of verdict.lines) input.log(`  ${line}`);
  return verdict.ok ? null : { kind: verdict.kind, reason: verdict.reason };
}

/**
 * The steps the CI rules judge, as the legacy queue chose them: the CI step, the pre-push hook of
 * a `ship_ci=pre-push` repo, or the merge gate of a repo with no CI. A PR that changes its step
 * scripts runs CI twice, and both runs are judged: neither may pass on forged suite lines.
 */
export function judgedStepNames(
  decl: ShipDeclaration,
  steps: ReadonlyArray<{ readonly name: string; readonly hook?: unknown }>,
): ReadonlyArray<string> {
  const ci = decl.ci.trim();
  return steps
    .filter(
      (step) =>
        step.name === "ship_ci" ||
        (step.hook && ci === "pre-push") ||
        (step.name === "ship_merge_gate" && !ci),
    )
    .map((step) => step.name);
}

/** Whether this run is judged (the base adopted ci.parallel); the reason goes to the log. */
export async function judgeThisRun(input: {
  readonly run: ProcessRunner;
  readonly worktree: string;
  readonly base: string;
  readonly log: (text: string) => void;
}): Promise<boolean> {
  const verdict = await ciRunIsJudged(input);
  if (verdict.line) input.log(verdict.line);
  return verdict.judged;
}

/** Only CI secrets and Doppler configs already declared on the base may be sent or minted. */
export function secretAuthorizedDecl(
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

/** The base-floor declaration for CI services: base's services remain the floor until merged. */
export function serviceAuthorizedDecl(
  decl: ShipDeclaration,
  baseDecl: ShipDeclaration | null | undefined,
): ShipDeclaration {
  if (baseDecl === undefined) return decl;
  return baseDecl ?? { ...decl, ciServices: [], ciEnv: "" };
}

/** Declared CI secrets this worker holds in its own environment; the rest are said, never invented. */
export function declaredSecrets(
  decl: ShipDeclaration,
  log: (text: string) => void,
): Record<string, string> {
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

/** Judges the stamped output of the judged step; null when it passes, else the failure reason. */
export async function judgeStepOutput(input: {
  readonly run: ProcessRunner;
  readonly jobId: string;
  readonly worktree: string;
  readonly base: string;
  readonly output: string;
  readonly effectiveWorkers?: number | undefined;
  readonly log: (text: string) => void;
}): Promise<string | null> {
  const verdict = await judgeCiRun({
    run: input.run,
    runId: input.jobId,
    worktree: input.worktree,
    base: input.base,
    output: input.output,
    effectiveWorkers: input.effectiveWorkers,
    overrideOk: false,
  });
  for (const line of verdict.lines) input.log(line);
  return verdict.ok ? null : verdict.reason;
}

/** Ensures remote MarsCode tools and owner `exceptions.json` are current before running remote CI. */
export async function prepareRemoteHostBeforeCi(input: {
  readonly deps: Pick<
    ShipQueueDeps,
    "ensureRemoteHostCurrent" | "syncRemoteExceptions" | "runRemote"
  >;
  readonly host: CiHostEntry & { readonly ssh: string };
  readonly jobId?: string | undefined;
  readonly log: (text: string) => void;
}): Promise<
  | { readonly kind: "ready" }
  | { readonly kind: "fail"; readonly reason: string }
  | { readonly kind: "infra"; readonly detail: string }
> {
  await input.deps.ensureRemoteHostCurrent?.({
    host: input.host,
    ...(input.jobId ? { jobId: input.jobId } : {}),
    log: input.log,
  });
  const exc = await input.deps.syncRemoteExceptions?.({
    host: input.host,
    log: input.log,
    runRemote: input.deps.runRemote,
  });
  if (!exc || exc.ok) return { kind: "ready" };
  if (exc.status === "local_refused") {
    return { kind: "fail", reason: `exceptions_sync_refused ${exc.error}` };
  }
  return { kind: "infra", detail: `exceptions sync: ${exc.error}` };
}

/** The stage header a services failure prints (the legacy queue's `ci-services` stage). */
export const CI_SERVICES_HEADER =
  "=== ci-services: the services the job's CI starts on its CI host ===";

/** Records a services setup or teardown as a timed entry of the job (PLAYBOOK §14.2). */
export type ServiceTiming = (name: string, ms: number, ok: boolean) => void;

/** CI hosts other open jobs hold right now, for routing's settle window. */
export function activeLeases(root: string, selfId: string): ReadonlyArray<ActiveRouteLease> {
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

/** Runs `body` on this host with the job's services up, always tearing them down on exit. */
export async function runLocalSteps(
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
