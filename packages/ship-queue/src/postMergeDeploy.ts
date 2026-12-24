// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Interactive post-merge deploy approval and synchronous deploy execution inside ship-queue.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  AUTO_DEPLOY_APPROVED_VIA,
  isAutoDeployAllowedEnv,
  type SignedDeployApprovalEnvelope,
} from "@t3tools/guard-protocol/deploy-approval";
import type {
  DeployApprovalRequestReply,
  GuardDeployRequestSpec,
} from "@t3tools/guard-protocol/deploy-request";

import type { SubcommandIo } from "./cliSubcommands.ts";
import type { ShipDeclaration } from "./declaration.ts";
import {
  beginApprovedDeploy,
  endApprovedDeploy,
  hasApprovedDeploy,
  waitForDeployLane,
} from "./deployLane.ts";
import { executeRepoDeploy, loadDeployRepo } from "./deployRunner.ts";
import {
  cleanupManagedDeployApprovalFile,
  declaredDeployCommands,
  declaredDeployTargets,
  dismissRepoDeployPrompt,
  evaluateProdGuard,
  hasAnyDeployTarget,
  isValidDeployRepoSlug,
  normalizeDeployRepoKey,
  readRepoDeployState,
  recordPostMergeDeployState,
  repoDeployApprovalsDir,
  repoDeployLockPath,
  repoDeployLogsDir,
} from "./deployState.ts";
import { appendLog, mark, readJob, readLog, updateJob } from "./jobStore.ts";
import { markerValue } from "./markers.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

const DEPLOY_APPROVAL_TIMEOUT_MS = 600_000;
const DEPLOY_WAIT_STATE_DELAY_MS = 250;
const DEPLOY_DONE_RE = /^(?:DEPLOY_EXIT=-?\d+|DEPLOY_SKIPPED )/m;
const DEPLOY_EXIT_RE = /^DEPLOY_EXIT=(-?\d+)\b/m;
const DEPLOY_APPROVED_RE = /^DEPLOY_APPROVED /gm;
const DEPLOY_PHASE_EXIT_RE = /^DEPLOY_PHASE_EXIT=/gm;
const MAX_DEPLOY_PHASES = 2;
const MAX_DEPLOY_LOG_TAIL_BYTES = 8 * 1024;

function recordDeployExit(root: string, jobId: string, exitCode: number, line: string): void {
  updateJob(root, jobId, { deploy_exit: exitCode });
  mark(root, jobId, line);
}

export function hasPostMergeDeployOutcome(logText: string): boolean {
  return DEPLOY_DONE_RE.test(logText);
}

function writeApprovalEnvelopeFile(
  root: string,
  repoKey: string,
  runId: string,
  envelope: SignedDeployApprovalEnvelope,
): string {
  const dir = repoDeployApprovalsDir(root, repoKey);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = NodePath.join(dir, `${runId}.json`);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(tmp, target);
  return target;
}

function readLogTail(logPath: string): string {
  try {
    const stat = NodeFS.statSync(logPath);
    if (stat.size <= 0) return "";
    const start = Math.max(0, stat.size - MAX_DEPLOY_LOG_TAIL_BYTES);
    const len = stat.size - start;
    const fd = NodeFS.openSync(logPath, "r");
    try {
      const buf = Buffer.alloc(len);
      const read = NodeFS.readSync(fd, buf, 0, len, start);
      const text = buf.subarray(0, read).toString("utf8").trim();
      return start > 0 ? `... (truncated)\n${text}` : text;
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    return "";
  }
}

/**
 * Records post-merge deploy state and, when a deploy approval broker is wired, opens the
 * interactive MarsCode approval modal in the submitter's thread, waits for the owner's choice,
 * runs the approved deploy under `deploy.lock`, and writes `DEPLOY_*` markers back to the job log.
 */
export async function runPostMergeDeploy(input: {
  readonly deps: ShipQueueDeps;
  readonly job: JobRecord;
  readonly pr: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly decl: ShipDeclaration;
  readonly postMergeRan: boolean;
  readonly postMergeExit?: number | undefined;
  readonly onBeforeInteractiveDeploy?: (() => void) | undefined;
}): Promise<void> {
  const { deps, job, pr, baseRef, baseSha, decl } = input;
  const targets = declaredDeployTargets(decl);
  if (!hasAnyDeployTarget(targets)) return;

  const repoKey = normalizeDeployRepoKey(decl) || job.repo.trim();
  if (!isValidDeployRepoSlug(repoKey)) return;

  const state = recordPostMergeDeployState({
    root: deps.root,
    repo: job.repo,
    primary: job.primary,
    baseRef,
    baseSha,
    decl,
    jobId: job.id,
    pr,
    threadId: job.thread_id,
    title: job.title,
    postMergeRan: input.postMergeRan,
    postMergeExit: input.postMergeExit,
    now: deps.clock.now(),
  });

  if (!deps.requestDeployApproval) return;
  const existingLog = readLog(deps.root, job.id);
  if (DEPLOY_DONE_RE.test(existingLog)) {
    const match = DEPLOY_EXIT_RE.exec(existingLog);
    const parsedExit = match?.[1] !== undefined ? Number.parseInt(match[1], 10) : Number.NaN;
    if (job.deploy_exit === undefined && Number.isFinite(parsedExit)) {
      updateJob(deps.root, job.id, { deploy_exit: parsedExit });
    }
    if (job.waiting_for === "deploy") updateJob(deps.root, job.id, { waiting_for: undefined });
    return;
  }
  const approvedCount = (existingLog.match(DEPLOY_APPROVED_RE) ?? []).length;
  const phaseDoneCount = (existingLog.match(DEPLOY_PHASE_EXIT_RE) ?? []).length;
  if (approvedCount > phaseDoneCount) {
    appendLog(
      deps.root,
      job.id,
      "post-merge deploy was already approved before worker recovery; refusing to re-run automatically",
    );
    recordDeployExit(
      deps.root,
      job.id,
      1,
      `DEPLOY_EXIT=1 sha=${baseSha.slice(0, 12)} error=interrupted_during_deploy`,
    );
    if (job.waiting_for === "deploy") updateJob(deps.root, job.id, { waiting_for: undefined });
    return;
  }

  const commands = declaredDeployCommands(decl);
  const lanePath = repoDeployLockPath(deps.root, repoKey);
  if (phaseDoneCount >= MAX_DEPLOY_PHASES) {
    recordDeployExit(
      deps.root,
      job.id,
      1,
      `DEPLOY_EXIT=1 sha=${baseSha.slice(0, 12)} error=deploy_phase_limit_exceeded`,
    );
    if (job.waiting_for === "deploy") updateJob(deps.root, job.id, { waiting_for: undefined });
    return;
  }
  try {
    for (let phase = phaseDoneCount; phase < MAX_DEPLOY_PHASES; phase += 1) {
      const lane = await waitForDeployLane({
        lockPath: lanePath,
        self: deps.self,
        isAlive: deps.isProcessAlive,
        onWait: () => {
          appendLog(deps.root, job.id, `waiting for the running deploy of ${repoKey} to end`);
          updateJob(deps.root, job.id, { waiting_for: "deploy", worker: deps.self });
          input.onBeforeInteractiveDeploy?.();
        },
      });
      if (lane === "timeout") {
        recordDeployExit(
          deps.root,
          job.id,
          75,
          `DEPLOY_EXIT=75 sha=${baseSha.slice(0, 12)} error=deploy_lane_busy`,
        );
        return;
      }
      if (lane === "waited" || phase > 0) {
        const latest = await loadDeployRepo(deps.root, job.primary, deps);
        if (typeof latest !== "string" && latest.sha !== baseSha) {
          appendLog(
            deps.root,
            job.id,
            `${latest.ref} moved to ${latest.sha.slice(0, 12)} before this deploy; the newer head needs its own deploy`,
          );
          mark(deps.root, job.id, `DEPLOY_SKIPPED job=${job.id} reason=superseded`);
          return;
        }
      }
      const currentState =
        phase === 0 && lane === "free" ? state : readRepoDeployState(deps.root, repoKey);
      const prodGuard = await evaluateProdGuard({
        primary: job.primary,
        targetSha: baseSha,
        targets,
        testSha: currentState?.testSha,
        run: deps.run,
      });

      const deploySpec: GuardDeployRequestSpec = {
        repo: repoKey,
        sha: baseSha,
        baseRef,
        pr,
        ...(job.title ? { title: job.title } : {}),
        targets,
        ...(commands ? { commands } : {}),
        ...(currentState?.testSha ? { testSha: currentState.testSha } : {}),
        ...(currentState?.prodSha ? { prodSha: currentState.prodSha } : {}),
        ...(input.postMergeRan
          ? {
              postMergeSync: {
                ran: true,
                ...(input.postMergeExit !== undefined ? { exitCode: input.postMergeExit } : {}),
              },
            }
          : {}),
        prodGuard,
      };

      mark(
        deps.root,
        job.id,
        `DEPLOY_APPROVAL job=${job.id} repo=${repoKey} sha=${baseSha.slice(0, 12)}`,
      );
      const waitTimer = setTimeout(() => {
        updateJob(deps.root, job.id, { waiting_for: "deploy", worker: deps.self });
        input.onBeforeInteractiveDeploy?.();
      }, DEPLOY_WAIT_STATE_DELAY_MS);
      waitTimer.unref();
      let approvalFile: string | undefined;
      let approved = false;
      try {
        let reply: DeployApprovalRequestReply;
        try {
          reply = await deps.requestDeployApproval({
            deploy: deploySpec,
            cwd: job.primary,
            jobId: job.id,
            timeoutMs: DEPLOY_APPROVAL_TIMEOUT_MS,
          });
        } finally {
          clearTimeout(waitTimer);
        }
        if (!reply.ok || !reply.env || !reply.approval) {
          const skippedByOwner = reply.skipped === true || reply.denied === true;
          if (skippedByOwner) {
            dismissRepoDeployPrompt({
              root: deps.root,
              repo: repoKey,
              now: deps.clock.now(),
            });
          }
          const reason = skippedByOwner ? "owner_skipped" : reply.error || "not_approved";
          mark(deps.root, job.id, `DEPLOY_SKIPPED job=${job.id} reason=${markerValue(reason)}`);
          return;
        }
        approved = true;
        beginApprovedDeploy(lanePath);
        const isAutoReply =
          reply.auto === true || reply.approval.payload.approvedVia === AUTO_DEPLOY_APPROVED_VIA;
        if (isAutoReply && !isAutoDeployAllowedEnv(reply.env)) {
          appendLog(
            deps.root,
            job.id,
            `refusing auto-deploy approval for disallowed env '${reply.env}'`,
          );
          recordDeployExit(
            deps.root,
            job.id,
            1,
            `DEPLOY_EXIT=1 env=${reply.env} sha=${baseSha.slice(0, 12)} error=auto_deploy_blocked_for_prod`,
          );
          return;
        }
        if (phase > 0 && isAutoReply) {
          appendLog(
            deps.root,
            job.id,
            `refusing duplicate auto-deploy phase for env '${reply.env}' after prior phase completed`,
          );
          recordDeployExit(
            deps.root,
            job.id,
            1,
            `DEPLOY_EXIT=1 env=${reply.env} sha=${baseSha.slice(0, 12)} error=duplicate_auto_deploy_phase`,
          );
          return;
        }

        const approvalId = reply.approval.payload.approvalId;
        const autoSuffix = isAutoReply ? " auto=true" : "";
        mark(
          deps.root,
          job.id,
          `DEPLOY_APPROVED job=${job.id} env=${reply.env} sha=${baseSha.slice(0, 12)} approval=${markerValue(approvalId)}${autoSuffix}`,
        );

        const runId = `dep-${Date.now()}-${NodeCrypto.randomBytes(3).toString("hex")}`;
        const logFile = NodePath.join(repoDeployLogsDir(deps.root, repoKey), `${runId}.log`);
        approvalFile = writeApprovalEnvelopeFile(deps.root, repoKey, runId, reply.approval);
        let capturedErr = "";
        const io: SubcommandIo = {
          stdout: () => {},
          stderr: (text) => {
            capturedErr += text;
          },
          env: process.env,
          cwd: job.primary,
        };

        updateJob(deps.root, job.id, {
          waiting_for: undefined,
          deploy_active: true,
          worker: deps.self,
        });
        input.onBeforeInteractiveDeploy?.();
        const res = await executeRepoDeploy({
          root: deps.root,
          where: job.primary,
          env: reply.env,
          expectedSha: baseSha,
          runId,
          logFile,
          approvalFile,
          anchorChildToBroker: true,
          threadId: job.thread_id,
          actor: reply.approval.payload.approvedVia,
          io,
          deps,
        });

        const tail = readLogTail(res.logPath ?? logFile);
        if (tail) appendLog(deps.root, job.id, tail);
        else if (capturedErr.trim()) appendLog(deps.root, job.id, capturedErr.trim());

        if (
          isAutoReply &&
          reply.env === "test" &&
          targets.prod &&
          res.exitCode === 0 &&
          phase + 1 < MAX_DEPLOY_PHASES
        ) {
          mark(
            deps.root,
            job.id,
            `DEPLOY_PHASE_EXIT=0 env=test sha=${baseSha.slice(0, 12)} log=${markerValue(res.logPath ?? logFile)}`,
          );
          continue;
        }

        const errSuffix = res.error ? ` error=${markerValue(res.error)}` : "";
        recordDeployExit(
          deps.root,
          job.id,
          res.exitCode,
          `DEPLOY_EXIT=${res.exitCode} env=${reply.env} sha=${baseSha.slice(0, 12)} log=${markerValue(res.logPath ?? logFile)}${errSuffix}`,
        );
        return;
      } finally {
        cleanupManagedDeployApprovalFile(deps.root, repoKey, approvalFile);
        try {
          if (approved) endApprovedDeploy(lanePath);
          if (!hasApprovedDeploy(lanePath)) {
            await deps.onDeployFinished?.({ repo: repoKey, jobId: job.id });
          }
        } catch {
          // best-effort grant cleanup after deploy finishes
        }
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog(deps.root, job.id, `post-merge deploy error: ${message}`);
    recordDeployExit(
      deps.root,
      job.id,
      1,
      `DEPLOY_EXIT=1 sha=${baseSha.slice(0, 12)} error=${markerValue(message)}`,
    );
  } finally {
    const current = readJob(deps.root, job.id);
    if (current?.waiting_for === "deploy" || current?.deploy_active) {
      updateJob(deps.root, job.id, { waiting_for: undefined, deploy_active: undefined });
    }
  }
}
