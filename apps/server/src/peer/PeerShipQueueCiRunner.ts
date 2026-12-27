// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Executes PeerLink-dispatched ship-queue CI jobs with isolated worktrees, warm Cargo slots, services, evidence, and pass proofs.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { PEER_LINK_SHIP_QUEUE_MAX_BUNDLE_BYTES } from "@t3tools/contracts/peerLink";
import type {
  ShipQueueCiRunRequest,
  ShipQueueCiRunStreamEvent,
} from "@t3tools/guard-protocol/ship-queue-ci-types";
import { evidencePackScript } from "@t3tools/ship-queue/ciEvidence";
import { planCiServices, type CiServicePlan } from "@t3tools/ship-queue/ciServicesPlan";
import {
  localServiceShell,
  startCiServices,
  stopCiServices,
} from "@t3tools/ship-queue/ciServicesRun";
import { tryAcquireLocalCiTargetSlot } from "@t3tools/ship-queue/ciSlot";
import { parseShipDeclaration, type ShipDeclaration } from "@t3tools/ship-queue/declaration";
import { readShipConfAtCommit } from "@t3tools/ship-queue/declarationFile";
import { gitOut } from "@t3tools/ship-queue/gitQueries";
import { buildHostProbeScript } from "@t3tools/ship-queue/hostProbe";
import { repoKey } from "@t3tools/ship-queue/jobStore";
import {
  buildRemotePassProofScript,
  parseRemotePassProof,
  type RemotePassProof,
} from "@t3tools/ship-queue/remotePassProof";
import {
  parseSafeStepCommand,
  runLocalStep,
  type StepJobContext,
} from "@t3tools/ship-queue/stepRunner";
import { buildToolchainShellSetup } from "@t3tools/ship-queue/toolchainEnv";
import type { ProcessRunner } from "@t3tools/ship-queue/types";

import {
  boundPeerStepEvent,
  cleanupPeerCiWorkspace,
  decodeStrictBase64,
  preparePeerCiWorkspace,
  provisionPeerCiDataPaths,
} from "./PeerShipQueueCiPrep.ts";
import { loadOrSynthesizeCiManifest } from "./PeerShipQueueCiProbe.ts";

const MAX_CONCURRENT_PEER_CI_JOBS = 4;
const MAX_STREAM_EVIDENCE_CHARS = 1_500_000;

export class PeerCiConcurrencyGate {
  private active = 0;
  private readonly max: number;

  constructor(max = MAX_CONCURRENT_PEER_CI_JOBS) {
    this.max = max;
  }

  tryAcquire(): (() => void) | null {
    if (this.active >= this.max) return null;
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
    };
  }
}

export async function runPeerCiJob(input: {
  readonly payload: ShipQueueCiRunRequest;
  readonly queueRoot: string;
  readonly homeDir?: string | undefined;
  readonly manifestPath?: string | undefined;
  readonly cloneUrlOverride?: string | undefined;
  readonly run: ProcessRunner;
  readonly concurrencyGate: PeerCiConcurrencyGate;
  readonly withRepoLock: <T>(repo: string, fn: () => Promise<T>) => Promise<T>;
  readonly write: (event: ShipQueueCiRunStreamEvent) => void;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { payload, run, write, signal } = input;
  const emitInfra = (detail: string) => {
    write({ type: "result", kind: "infra", detail });
    write({ type: "exit", code: 1 });
  };
  const emitRefused = (detail: string) => {
    write({ type: "result", kind: "refused", detail });
    write({ type: "exit", code: 1 });
  };

  for (const step of payload.steps) {
    const parsed = parseSafeStepCommand(step.cmdline);
    if (!parsed.ok) {
      emitRefused(parsed.error);
      return;
    }
  }

  const bundleBytes = decodeStrictBase64(payload.bundleBase64);
  if (!bundleBytes || bundleBytes.byteLength > PEER_LINK_SHIP_QUEUE_MAX_BUNDLE_BYTES) {
    emitInfra("invalid or oversized git bundle payload");
    return;
  }

  const releaseSlot = input.concurrencyGate.tryAcquire();
  if (!releaseSlot) {
    emitInfra(`peer CI worker at concurrency limit (${MAX_CONCURRENT_PEER_CI_JOBS})`);
    return;
  }

  let repoDir = "";
  let worktreeDir = "";
  let stepTreeDir = "";
  let runQueueRoot = "";
  let bundlePath = "";
  let bodyFilePath = "";
  let liveLogPath = "";
  let baseRefName = "";
  let tipRefName = "";
  let targetSlot: ReturnType<typeof tryAcquireLocalCiTargetSlot> = null;
  let terminalEvent: Extract<ShipQueueCiRunStreamEvent, { readonly type: "result" }> = {
    type: "result",
    kind: "infra",
    detail: "peer CI run ended unexpectedly",
  };
  let exitCode = 1;

  try {
    const homeDir = input.homeDir ?? NodeOS.homedir();
    const { manifest, dataRoot, localEntry } = loadOrSynthesizeCiManifest({
      homeDir,
      manifestPath: input.manifestPath,
    });
    const key = repoKey(payload.repo);
    const nonce = NodeCrypto.randomBytes(6).toString("hex");
    const isolatedJobId = `${payload.jobId}-${nonce}`;
    const workBase = NodePath.join(dataRoot.expanded, "peer-ci", key);
    runQueueRoot = NodePath.join(workBase, `${isolatedJobId}-state`);
    bundlePath = NodePath.join(workBase, `${isolatedJobId}.bundle`);
    bodyFilePath = NodePath.join(workBase, `${isolatedJobId}-body.md`);
    liveLogPath = NodePath.join(workBase, `${isolatedJobId}.live.log`);
    worktreeDir = NodePath.join(workBase, `${isolatedJobId}-wt`);
    stepTreeDir = NodePath.join(workBase, `${isolatedJobId}-steps`);
    baseRefName = `refs/ci/${payload.jobId}/base-${nonce}`;
    tipRefName = `refs/ci/${payload.jobId}/active-${nonce}`;

    NodeFS.mkdirSync(workBase, { recursive: true, mode: 0o700 });
    NodeFS.mkdirSync(runQueueRoot, { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(bundlePath, bundleBytes, { mode: 0o600 });
    if (payload.body) {
      NodeFS.writeFileSync(bodyFilePath, payload.body, { mode: 0o600 });
    }

    const pathProblem = await provisionPeerCiDataPaths({
      hostName: localEntry.name,
      dataRootExpanded: dataRoot.expanded,
      ciPaths: payload.ciPaths,
      run,
      log: (text) => write({ type: "log", text }),
    });
    if (pathProblem) {
      terminalEvent = {
        type: "result",
        kind: pathProblem.kind === "admin" ? "refused" : "infra",
        detail: pathProblem.reason,
      };
      return;
    }

    const prepared = await preparePeerCiWorkspace({
      payload,
      dataRootExpanded: dataRoot.expanded,
      key,
      bundlePath,
      worktreeDir,
      stepTreeDir,
      baseRefName,
      tipRefName,
      cloneUrlOverride: input.cloneUrlOverride,
      run,
      withRepoLock: input.withRepoLock,
      log: (text) => write({ type: "log", text }),
    });
    if (prepared.kind === "need_full_bundle") {
      terminalEvent = { type: "result", kind: "need_full_bundle", detail: prepared.detail };
      exitCode = 0;
      return;
    }
    if (prepared.kind === "refused") {
      terminalEvent = { type: "result", kind: "refused", detail: prepared.detail };
      return;
    }
    if (prepared.kind === "infra") {
      terminalEvent = { type: "result", kind: "infra", detail: prepared.detail };
      return;
    }
    repoDir = prepared.repoDir;

    targetSlot = tryAcquireLocalCiTargetSlot({
      dataRoot: dataRoot.expanded,
      repoKey: key,
      jobId: isolatedJobId,
    });

    const confAtBase = await readShipConfAtCommit(run, worktreeDir, payload.ontoSha);
    const playbookAtBase =
      confAtBase !== null
        ? ((await gitOut(run, worktreeDir, ["show", `${payload.ontoSha}:playbook.json`])) ?? "")
        : "";
    const baseDecl: ShipDeclaration | null =
      confAtBase !== null
        ? parseShipDeclaration(confAtBase.text, playbookAtBase, confAtBase.file)
        : null;

    let servicePlan: CiServicePlan | null = null;
    if (payload.ciServices.length > 0) {
      const allowedServices = new Set([
        ...(baseDecl?.ciServices ?? []),
        ...(prepared.tipDecl?.ciServices ?? []),
      ]);
      const unauthorized = payload.ciServices.filter((s) => !allowedServices.has(s));
      if (unauthorized.length > 0) {
        terminalEvent = {
          type: "result",
          kind: "refused",
          detail: `requested ship_ci_service (${unauthorized.join(", ")}) not declared in base or tip .ship-queue.conf`,
        };
        return;
      }
      // Match `serviceAuthorizedDecl`: base owns `ciEnv` and base services; `planCiServices`
      // merges tip-added services from `worktree` at `tipSha`.
      const serviceDecl: ShipDeclaration | null =
        baseDecl ??
        (prepared.tipDecl !== null ? { ...prepared.tipDecl, ciServices: [], ciEnv: "" } : null);
      if (!serviceDecl) {
        terminalEvent = {
          type: "result",
          kind: "refused",
          detail: "ship_ci_service requested without a valid .ship-queue.conf at base or tip",
        };
        return;
      }
      const planned = await planCiServices({
        run,
        worktree: worktreeDir,
        tip: payload.tipSha,
        repo: payload.repo,
        jobId: isolatedJobId,
        decl: serviceDecl,
      });
      if (!planned.ok) {
        terminalEvent = { type: "result", kind: "refused", detail: planned.reason };
        return;
      }
      servicePlan = planned.plan;
    }

    const serviceShell = localServiceShell(run, worktreeDir);
    let ciServiceEnv: Readonly<Record<string, string>> | undefined;
    try {
      if (servicePlan) {
        const started = await startCiServices(serviceShell, servicePlan, (text) =>
          write({ type: "log", text }),
        );
        write({
          type: "service_timing",
          name: "ci_services_up",
          ms: started.setupMs,
          ok: started.kind === "up",
        });
        if (started.kind === "refused") {
          terminalEvent = { type: "result", kind: "refused", detail: started.reason };
          return;
        }
        if (started.kind === "failed") {
          terminalEvent = {
            type: "result",
            kind: "infra",
            detail: `services on peer: ${started.reason}`,
          };
          return;
        }
        ciServiceEnv = started.env;
      }

      write({
        type: "log",
        text: `running CI on peer ${NodeOS.hostname()} (worktree ${worktreeDir} of ${repoDir})`,
      });

      const stepCtx: StepJobContext = {
        jobId: payload.jobId,
        repo: payload.repoName,
        primary: repoDir,
        worktree: worktreeDir,
        branch: payload.branch,
        baseRef: baseRefName,
        baseSha: payload.baseSha,
        ontoSha: payload.ontoSha,
        tipSha: payload.tipSha,
        ghRepo: payload.repo,
        queueRoot: runQueueRoot,
        stepTree: stepTreeDir,
        dataRoot: dataRoot.expanded,
        toolchain: manifest.toolchain,
        ...(localEntry.ipc_factor !== undefined ? { hostIpcFactor: localEntry.ipc_factor } : {}),
        ...(payload.pr !== undefined ? { pr: payload.pr } : {}),
        ...(payload.jobsBehind !== undefined ? { jobsBehind: payload.jobsBehind } : {}),
        ...(payload.ownerApproved !== undefined ? { ownerApproved: payload.ownerApproved } : {}),
        ...(payload.approvedGates ? { approvedGates: payload.approvedGates } : {}),
        ...(payload.verifiedOpenIssues ? { verifiedOpenIssues: payload.verifiedOpenIssues } : {}),
        ...(payload.ciEnvFile ? { ciEnvFile: payload.ciEnvFile } : {}),
        ...(payload.body ? { bodyFile: bodyFilePath } : {}),
        ...(ciServiceEnv ? { ciServiceEnv } : {}),
        ...(payload.ciCores !== undefined ? { ciCores: payload.ciCores } : {}),
        ...(payload.ciWorkers !== undefined ? { ciWorkers: payload.ciWorkers } : {}),
        ...(targetSlot ? { cargoTargetDir: targetSlot.cargoTargetDir } : {}),
      };

      let stopped = false;
      for (const step of payload.steps) {
        if (signal.aborted) {
          terminalEvent = {
            type: "result",
            kind: "infra",
            detail: "peer CI run cancelled by caller",
          };
          return;
        }
        const startedAt = Date.now();
        const res = await runLocalStep({
          mode: "ci",
          ctx: stepCtx,
          cmdline: step.cmdline,
          homeDir,
          secrets: payload.secrets,
          withholdSecrets: step.withholdSecrets,
          timeoutMs: step.timeoutMs,
          stamp: step.stamp,
          supervise: {
            liveLogPath,
            jobId: payload.jobId,
            label: step.name,
            log: (text) => write({ type: "log", text }),
            isCancelled: () => signal.aborted,
          },
          run,
        });
        const durationMs = Date.now() - startedAt;
        write(
          boundPeerStepEvent({
            name: step.name,
            exitCode: res.exitCode,
            stdout: res.stdout,
            stderr: res.stderr,
            durationMs,
          }),
        );
        if (res.exitCode !== 0) {
          if (payload.ciEvidence.length > 0) {
            const packed = await run({
              command: "bash",
              args: [
                "-c",
                evidencePackScript({
                  jobId: payload.jobId,
                  exitCode: res.exitCode,
                  paths: payload.ciEvidence,
                }),
              ],
              cwd: worktreeDir,
              timeoutMs: 300_000,
            }).catch(() => null);
            const trimmed = packed?.stdout.trim() ?? "";
            if (trimmed && trimmed.length <= MAX_STREAM_EVIDENCE_CHARS) {
              write({ type: "evidence", base64: trimmed });
            } else if (trimmed) {
              write({
                type: "log",
                text: `omitted PeerLink CI evidence (${trimmed.length} base64 chars exceeds stream limit)`,
              });
            }
          }
          stopped = true;
          break;
        }
      }

      let passProof: RemotePassProof | undefined;
      if (!stopped && payload.steps.length > 0 && payload.includePassProof) {
        const probeScript = buildHostProbeScript(manifest);
        const proofScript = buildRemotePassProofScript({
          setup: buildToolchainShellSetup(),
          worktree: worktreeDir,
          excludes: payload.passExcludes,
          probeScript,
        });
        const proofRes = await run({
          command: "bash",
          args: ["-c", proofScript],
          cwd: worktreeDir,
          timeoutMs: 120_000,
        }).catch(() => null);
        if (proofRes && proofRes.exitCode === 0) {
          passProof = parseRemotePassProof(proofRes.stdout);
        }
      }

      terminalEvent = { type: "result", kind: "ran", ...(passProof ? { passProof } : {}) };
      exitCode = 0;
    } finally {
      if (servicePlan) {
        const stoppedSvc = await stopCiServices(serviceShell, servicePlan, (text) =>
          write({ type: "log", text }),
        );
        write({
          type: "service_timing",
          name: "ci_services_down",
          ms: stoppedSvc.teardownMs,
          ok: stoppedSvc.ok,
        });
      }
    }
  } catch (err: unknown) {
    terminalEvent = {
      type: "result",
      kind: "infra",
      detail: err instanceof Error ? err.message : String(err),
    };
    exitCode = 1;
  } finally {
    try {
      try {
        targetSlot?.release();
      } catch {
        // Best-effort target slot release.
      }
      await cleanupPeerCiWorkspace({
        repo: payload.repo,
        repoDir,
        worktreeDir,
        stepTreeDir,
        runQueueRoot,
        bundlePath,
        bodyFilePath,
        liveLogPath,
        baseRefName,
        tipRefName,
        run,
        withRepoLock: input.withRepoLock,
      });
    } finally {
      releaseSlot();
    }
    write(terminalEvent);
    write({ type: "exit", code: exitCode });
  }
}
