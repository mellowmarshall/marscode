// oxlint-disable effecttsgo/global-date -- Bounded multi-host remote CI failover before falling back to local execution.
import type { CiHostEntry } from "./ciHosts.ts";
import type { CiPlacement } from "./ciPlacement.ts";
import { runRemoteCi, type RemoteStep } from "./ciRemote.ts";
import { runPeerLinkCi } from "./ciRemotePeer.ts";
import type { ActiveRouteLease } from "./ciRouter.ts";
import { serviceToolSpecs, type CiServicePlan } from "./ciServicesPlan.ts";
import type { CiWorkerBudget } from "./ciWorkerBudget.ts";
import { ensureCiDataPaths, prepareRemoteHostBeforeCi } from "./ciStepsPrep.ts";
import type { ShipDeclaration } from "./declaration.ts";
import {
  needsRemotePassProof,
  remotePassProbeScriptFor,
  type RemotePassProof,
} from "./remotePassProof.ts";
import type { StepJobContext } from "./stepRunner.ts";
import type { JobRecord, ProcessResult, ShipQueueDeps } from "./types.ts";

export const MAX_REMOTE_FAILOVER_ATTEMPTS = 8;

export type RemoteFailoverOutcome =
  | {
      readonly kind: "ran";
      readonly passProof?: RemotePassProof | undefined;
      readonly workerBudget?: CiWorkerBudget | undefined;
    }
  | { readonly kind: "cancelled" }
  | { readonly kind: "fail"; readonly reason: string }
  | { readonly kind: "wait"; readonly reason: string }
  | {
      readonly kind: "local";
      readonly placement: Extract<CiPlacement, { readonly kind: "local" }> | null;
    };

async function resolveLocalFallback(input: {
  readonly deps: ShipQueueDeps;
  readonly jobId: string;
  readonly effectiveDecl: ShipDeclaration;
  readonly serviceNames: ReadonlyArray<string>;
  readonly activeLeases: () => ReadonlyArray<ActiveRouteLease>;
  readonly log: (text: string) => void;
  readonly cancelled: () => boolean;
}): Promise<RemoteFailoverOutcome> {
  if (!input.deps.ciPlacer) return { kind: "local", placement: null };
  const localCheck = await input.deps.ciPlacer({
    jobId: input.jobId,
    decl: { ...input.effectiveDecl, ciLocalOnly: true },
    services: input.serviceNames,
    activeLeases: input.activeLeases(),
  });
  if (input.cancelled()) return { kind: "cancelled" };
  if (localCheck.kind === "fail") {
    input.log(`local fallback refused: ${localCheck.reason}`);
    return { kind: "fail", reason: localCheck.reason };
  }
  if (localCheck.kind === "wait") {
    input.log(`local fallback unavailable: ${localCheck.reason}`);
    return { kind: "wait", reason: localCheck.reason };
  }
  if (localCheck.kind === "remote") {
    const reason = `local_fallback_returned_remote host=${localCheck.host.name}`;
    input.log(`local fallback refused: ${reason}`);
    return { kind: "fail", reason };
  }
  return { kind: "local", placement: localCheck };
}

async function runSingleRemoteAttempt(input: {
  readonly deps: ShipQueueDeps;
  readonly jobId: string;
  readonly decl: ShipDeclaration;
  readonly effectiveDecl: ShipDeclaration;
  readonly host: CiHostEntry;
  readonly ctx: StepJobContext;
  readonly steps: ReadonlyArray<RemoteStep>;
  readonly secrets: Readonly<Record<string, string>>;
  readonly services: CiServicePlan | null;
  readonly serviceNames: ReadonlyArray<string>;
  readonly body: string;
  readonly manifestPath?: string | undefined;
  readonly log: (text: string) => void;
  readonly cancelled: () => boolean;
  readonly record: (name: string, at: string, res: ProcessResult, ms: number) => boolean;
  readonly serviceTiming: (at: string) => (name: string, ms: number, ok: boolean) => void;
  readonly ciServicesHeader: string;
}): Promise<
  | { readonly kind: "ran"; readonly passProof?: RemotePassProof | undefined }
  | { readonly kind: "fail"; readonly reason: string }
  | { readonly kind: "infra"; readonly detail: string }
> {
  const { deps, decl, effectiveDecl, host, ctx, steps, log } = input;
  try {
    if (host.peerEnvironmentId) {
      const proofNeed = needsRemotePassProof(effectiveDecl, {
        includeResubmitCi: steps.some((s) => s.name === "ship_ci"),
      });
      const peerRes = await runPeerLinkCi({
        host: { ...host, peerEnvironmentId: host.peerEnvironmentId },
        decl: effectiveDecl,
        ctx: { ...ctx, ontoSha: ctx.ontoSha ?? ctx.baseSha, tipSha: ctx.tipSha ?? "" },
        body: input.body,
        steps,
        secrets: input.secrets,
        ciTools: serviceToolSpecs(effectiveDecl.ciTools, input.serviceNames),
        serviceNames: input.serviceNames,
        onServiceTiming: input.serviceTiming(host.name),
        includePassProof: proofNeed.needsPassRecordProof || proofNeed.needsResubmitCiProof,
        run: deps.run,
        log,
        isCancelled: input.cancelled,
        onStep: (step, res, ms) =>
          input.record(step.name, host.name, res, ms) && !input.cancelled(),
      });
      if (peerRes.kind === "refused") {
        log(`${input.ciServicesHeader}\n  ${peerRes.detail}; the CI did not run`);
        return { kind: "fail", reason: `ci_services ${peerRes.detail}` };
      }
      return peerRes;
    }
    if (!host.ssh) {
      return { kind: "infra", detail: `host ${host.name} has neither ssh nor peerEnvironmentId` };
    }
    const sshHost = { ...host, ssh: host.ssh };
    const pathsMissing = await ensureCiDataPaths({
      decl,
      host: { name: sshHost.name, entry: sshHost },
      localDataRoot: ctx.dataRoot,
      run: deps.run,
      runRemote: deps.runRemote,
      log,
    });
    if (pathsMissing) {
      return pathsMissing.kind === "admin"
        ? { kind: "fail", reason: pathsMissing.reason }
        : { kind: "infra", detail: pathsMissing.reason };
    }

    const prepped = await prepareRemoteHostBeforeCi({
      deps,
      host: sshHost,
      jobId: input.jobId,
      log,
    });
    if (prepped.kind === "fail") return prepped;
    if (prepped.kind === "infra") return prepped;

    const remote = await runRemoteCi({
      host: sshHost,
      decl,
      ctx: { ...ctx, ontoSha: ctx.ontoSha ?? ctx.baseSha, tipSha: ctx.tipSha ?? "" },
      body: input.body,
      steps,
      secrets: input.secrets,
      services: input.services,
      onServiceTiming: input.serviceTiming(sshHost.name),
      passProbeScript: remotePassProbeScriptFor(decl, {
        manifestPath: input.manifestPath,
        env: process.env,
        includeResubmitCi: steps.some((s) => s.name === "ship_ci"),
      }),
      run: deps.run,
      runRemote: deps.runRemote,
      log,
      isCancelled: input.cancelled,
      nowMs: () => Date.now(),
      onStep: (step, res, ms) =>
        input.record(step.name, sshHost.name, res, ms) && !input.cancelled(),
    });
    if (remote.kind === "refused") {
      log(`${input.ciServicesHeader}\n  ${remote.detail}; the CI did not run`);
      return { kind: "fail", reason: `ci_services ${remote.detail}` };
    }
    return remote;
  } catch (err: unknown) {
    return { kind: "infra", detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Tries the initial remote CI host and, on `infra` failures, excludes failed hosts and retries
 * remaining eligible remote hosts (bounded by `MAX_REMOTE_FAILOVER_ATTEMPTS`) before falling back to local.
 */
export async function runRemoteCiWithFailover(input: {
  readonly deps: ShipQueueDeps;
  readonly job: JobRecord;
  readonly decl: ShipDeclaration;
  readonly effectiveDecl: ShipDeclaration;
  readonly initialHost: CiHostEntry;
  readonly initialWorkerBudget?: CiWorkerBudget | undefined;
  readonly ctx: StepJobContext;
  readonly steps: ReadonlyArray<RemoteStep & { readonly hook?: unknown }>;
  readonly secrets: Readonly<Record<string, string>>;
  readonly services: CiServicePlan | null;
  readonly serviceNames: ReadonlyArray<string>;
  readonly body: string;
  readonly manifestPath?: string | undefined;
  readonly log: (text: string) => void;
  readonly cancelled: () => boolean;
  readonly record: (name: string, at: string, res: ProcessResult, ms: number) => boolean;
  readonly serviceTiming: (at: string) => (name: string, ms: number, ok: boolean) => void;
  readonly activeLeases: () => ReadonlyArray<ActiveRouteLease>;
  readonly updateLease: (hostName: string) => boolean | void;
  readonly ciServicesHeader: string;
}): Promise<RemoteFailoverOutcome> {
  const { deps, job, effectiveDecl, serviceNames, log } = input;
  const localFallbackInput = {
    deps,
    jobId: job.id,
    effectiveDecl,
    serviceNames,
    activeLeases: input.activeLeases,
    log,
    cancelled: input.cancelled,
  };
  if (
    (!input.initialHost.ssh && !input.initialHost.peerEnvironmentId) ||
    input.steps.some((s) => s.hook)
  ) {
    return resolveLocalFallback(localFallbackInput);
  }

  const triedRemoteHosts = new Set<string>();
  let currentHost: CiHostEntry = input.initialHost;
  let currentBudget: CiWorkerBudget | undefined = input.initialWorkerBudget;

  while (triedRemoteHosts.size < MAX_REMOTE_FAILOVER_ATTEMPTS) {
    if (input.cancelled()) return { kind: "cancelled" };
    if (!currentHost.ssh && !currentHost.peerEnvironmentId) {
      return resolveLocalFallback(localFallbackInput);
    }
    const remoteHost = currentHost.name;
    triedRemoteHosts.add(remoteHost);
    const attempt =
      triedRemoteHosts.size > 1 && input.updateLease(remoteHost) === false
        ? ({ kind: "infra", detail: `ci_host_maintenance host=${remoteHost}` } as const)
        : await runSingleRemoteAttempt({
            deps,
            jobId: job.id,
            decl: input.decl,
            effectiveDecl,
            host: currentHost,
            ctx: {
              ...input.ctx,
              ...(currentBudget
                ? { ciCores: currentBudget.cores, ciWorkers: currentBudget.workers }
                : {}),
            },
            steps: input.steps,
            secrets: input.secrets,
            services: input.services,
            serviceNames,
            body: input.body,
            manifestPath: input.manifestPath,
            log,
            cancelled: input.cancelled,
            record: input.record,
            serviceTiming: input.serviceTiming,
            ciServicesHeader: input.ciServicesHeader,
          });
    if (attempt.kind === "ran") {
      return { ...attempt, ...(currentBudget ? { workerBudget: currentBudget } : {}) };
    }
    if (attempt.kind === "fail") {
      return attempt;
    }
    if (input.cancelled()) {
      return { kind: "cancelled" };
    }

    const infraDetail = attempt.detail;
    if (!deps.ciPlacer || triedRemoteHosts.size >= MAX_REMOTE_FAILOVER_ATTEMPTS) {
      log(`CI host ${remoteHost} unavailable (${infraDetail}); CI runs on this host`);
      return resolveLocalFallback(localFallbackInput);
    }

    const nextPlacement = await deps.ciPlacer({
      jobId: job.id,
      decl: effectiveDecl,
      services: serviceNames,
      activeLeases: input.activeLeases(),
      excludeHosts: [...triedRemoteHosts],
    });
    if (input.cancelled()) {
      return { kind: "cancelled" };
    }
    if (nextPlacement.kind === "remote") {
      if (triedRemoteHosts.has(nextPlacement.host.name)) {
        log(`CI host ${remoteHost} unavailable (${infraDetail}); CI runs on this host`);
        return resolveLocalFallback(localFallbackInput);
      }
      log(
        `CI host ${remoteHost} unavailable (${infraDetail}); trying next CI host ${nextPlacement.host.name}`,
      );
      if (nextPlacement.note) log(nextPlacement.note);
      currentHost = nextPlacement.host;
      currentBudget = nextPlacement.workerBudget;
      continue;
    }
    if (nextPlacement.kind === "local") {
      log(`CI host ${remoteHost} unavailable (${infraDetail}); CI runs on this host`);
      if (nextPlacement.note) log(nextPlacement.note);
      return { kind: "local", placement: nextPlacement };
    }
    if (nextPlacement.kind === "fail") {
      log(
        `CI host ${remoteHost} unavailable (${infraDetail}); local fallback refused: ${nextPlacement.reason}`,
      );
      return { kind: "fail", reason: nextPlacement.reason };
    }
    log(
      `CI host ${remoteHost} unavailable (${infraDetail}); local fallback unavailable: ${nextPlacement.reason}`,
    );
    return { kind: "wait", reason: nextPlacement.reason };
  }

  return resolveLocalFallback(localFallbackInput);
}
