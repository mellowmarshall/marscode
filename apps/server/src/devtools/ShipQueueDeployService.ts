// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Server-side Ship Queue post-merge deploy prompt listing, dismissal, and background triggering.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import type {
  SignDeployApprovalInput,
  SignDeployApprovalResult,
} from "@t3tools/guard-protocol/deploy-approval";
import { loadDeployRepo, resolveDeployTargetEnv } from "@t3tools/ship-queue/deployRunner";
import {
  DEPLOY_SHA_RE,
  dismissRepoDeployPrompt,
  evaluateProdGuard,
  isValidDeployRepoSlug,
  listRepoDeployStates,
  readRepoDeployState,
  reconcileActiveDeployRun,
  repoDeployLockPath,
  repoDeployLogsDir,
  writeRepoDeployState,
  type DeployEnvTarget,
  type PostMergeSyncSummary,
  type ProdGuardVerdict,
  type RepoDeployPrompt,
  type RepoDeployRun,
  type RepoDeployTargets,
} from "@t3tools/ship-queue/deployState";
import { defaultDeps } from "@t3tools/ship-queue/cli";
import { isProcessAlive, processStartTicks } from "@t3tools/ship-queue/processIdentity";
import { lockHolder } from "@t3tools/ship-queue/processLocks";
import { discoverRegisteredRepos } from "@t3tools/ship-queue/repoRequirements";

import {
  recordDeploySpawnError,
  spawnDetachedDeployProcess,
  writeDeployApprovalFile,
  type DeployProcessSpawner,
} from "./ShipQueueDeploySpawner.ts";

export interface ShipQueueDeployRunSummary {
  readonly runId: string;
  readonly env: DeployEnvTarget;
  readonly sha: string;
  readonly status: "running" | "done" | "failed";
  readonly startedAt: string;
  readonly endedAt?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly error?: string | undefined;
  readonly logPath: string;
  readonly threadId?: string | undefined;
}

export interface ShipQueueDeployPromptSummary {
  readonly repo: string;
  readonly primary: string;
  readonly testSha: string | null;
  readonly testDeployedAt: string | null;
  readonly prodSha: string | null;
  readonly prodDeployedAt: string | null;
  readonly defaultSha: string | null;
  readonly defaultDeployedAt: string | null;
  readonly prompt: {
    readonly id: string;
    readonly sha: string;
    readonly baseRef: string;
    readonly pr: number | null;
    readonly prs: ReadonlyArray<number>;
    readonly jobIds: ReadonlyArray<string>;
    readonly threadId: string | null;
    readonly threadIds: ReadonlyArray<string>;
    readonly title: string | null;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly targets: RepoDeployTargets;
    readonly postMergeSync: PostMergeSyncSummary | null;
    readonly prodGuard: ProdGuardVerdict;
  } | null;
  readonly activeRun: ShipQueueDeployRunSummary | null;
  readonly lastRun: ShipQueueDeployRunSummary | null;
}

export interface ShipQueueDeploysPayload {
  readonly queueRoot: string;
  readonly repos: ReadonlyArray<ShipQueueDeployPromptSummary>;
}

export type DeployApprovalSigner = (input: SignDeployApprovalInput) => SignDeployApprovalResult;

function toRunSummary(run: RepoDeployRun | null | undefined): ShipQueueDeployRunSummary | null {
  if (!run) return null;
  return {
    runId: run.runId,
    env: run.env,
    sha: run.sha,
    status: run.status,
    startedAt: run.startedAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    ...(typeof run.exitCode === "number" ? { exitCode: run.exitCode } : {}),
    ...(run.error ? { error: run.error } : {}),
    logPath: run.logPath,
    ...(run.threadId ? { threadId: run.threadId } : {}),
  };
}

function summarizePrompt(
  prompt: RepoDeployPrompt,
  prodGuard: ProdGuardVerdict,
): NonNullable<ShipQueueDeployPromptSummary["prompt"]> {
  return {
    id: prompt.id,
    sha: prompt.sha,
    baseRef: prompt.baseRef,
    pr: prompt.pr ?? null,
    prs: prompt.prs,
    jobIds: prompt.jobIds,
    threadId: prompt.threadId ?? null,
    threadIds: prompt.threadIds,
    title: prompt.title ?? null,
    createdAt: prompt.createdAt,
    updatedAt: prompt.updatedAt,
    targets: prompt.targets,
    postMergeSync: prompt.postMergeSync ?? null,
    prodGuard,
  };
}

export async function listShipQueueDeploys(queueRoot: string): Promise<ShipQueueDeploysPayload> {
  const deps = defaultDeps(queueRoot);
  const now = deps.clock.now();
  const states = listRepoDeployStates(queueRoot);
  const repos: ShipQueueDeployPromptSummary[] = [];

  for (const raw of states) {
    const state = reconcileActiveDeployRun(queueRoot, raw, isProcessAlive, now);
    let promptSummary: ShipQueueDeployPromptSummary["prompt"] = null;
    if (state.prompt) {
      const prodGuard = await evaluateProdGuard({
        primary: state.primary,
        targetSha: state.prompt.sha,
        targets: state.prompt.targets,
        testSha: state.testSha,
        run: deps.run,
      });
      promptSummary = summarizePrompt(state.prompt, prodGuard);
    }
    repos.push({
      repo: state.repo,
      primary: state.primary,
      testSha: state.testSha ?? null,
      testDeployedAt: state.testDeployedAt ?? null,
      prodSha: state.prodSha ?? null,
      prodDeployedAt: state.prodDeployedAt ?? null,
      defaultSha: state.defaultSha ?? null,
      defaultDeployedAt: state.defaultDeployedAt ?? null,
      prompt: promptSummary,
      activeRun: toRunSummary(state.activeRun),
      lastRun: toRunSummary(state.lastRun),
    });
  }

  return { queueRoot, repos };
}

export function dismissShipQueueDeploy(
  queueRoot: string,
  input: { readonly repo: string; readonly promptId?: string | undefined },
): { readonly ok: boolean; readonly dismissed: boolean; readonly error?: string | undefined } {
  const repo = input.repo.trim();
  if (!isValidDeployRepoSlug(repo)) {
    return { ok: false, dismissed: false, error: "Invalid repository slug" };
  }
  return dismissRepoDeployPrompt({
    root: queueRoot,
    repo,
    promptId: input.promptId?.trim() || undefined,
    now: new Date().toISOString(),
  });
}

export interface TriggerDeployResult {
  readonly ok: boolean;
  readonly status: number;
  readonly data?:
    | {
        readonly runId: string;
        readonly repo: string;
        readonly env: DeployEnvTarget;
        readonly sha: string;
        readonly logPath: string;
        readonly approvalId?: string | undefined;
        readonly holderPid?: number | undefined;
        readonly holderStartTicks?: string | undefined;
      }
    | undefined;
  readonly error?: string | undefined;
}

export async function triggerShipQueueDeploy(
  queueRoot: string,
  input: {
    readonly repo: string;
    readonly env: DeployEnvTarget;
    readonly sha?: string | undefined;
    readonly threadId?: string | undefined;
    readonly actor?: string | undefined;
    readonly signApproval?: DeployApprovalSigner | undefined;
    readonly spawnDeploy?: DeployProcessSpawner | undefined;
    readonly spawnEnv?: Readonly<Record<string, string | undefined>> | undefined;
  },
): Promise<TriggerDeployResult> {
  const repo = input.repo.trim();
  if (!isValidDeployRepoSlug(repo)) {
    return { ok: false, status: 400, error: "Invalid repository slug" };
  }
  const shaArg = input.sha?.trim();
  if (shaArg && !DEPLOY_SHA_RE.test(shaArg)) {
    return { ok: false, status: 400, error: "Invalid git SHA" };
  }

  const deps = defaultDeps(queueRoot);
  const initialState = readRepoDeployState(queueRoot, repo);
  const primary =
    initialState?.primary ||
    discoverRegisteredRepos(queueRoot).find(
      (r) => r.repo === repo || r.repo.split("/").at(-1) === repo,
    )?.primary;
  if (!primary) {
    return { ok: false, status: 404, error: `Repository '${repo}' has no registered checkout` };
  }

  const loaded = await loadDeployRepo(queueRoot, primary, deps);
  if (typeof loaded === "string") {
    return { ok: false, status: 400, error: loaded };
  }

  const resolved = resolveDeployTargetEnv(loaded.targets, input.env, loaded.repoKey);
  if (!resolved.ok) {
    return { ok: false, status: 400, error: resolved.error };
  }

  const expectedSha = shaArg?.toLowerCase();
  if (expectedSha && loaded.sha !== expectedSha) {
    return {
      ok: false,
      status: 409,
      error: `${loaded.ref} moved from ${expectedSha.slice(0, 7)} to ${loaded.sha.slice(0, 7)}; refresh before deploying`,
    };
  }

  // Re-read canonical state AFTER `git fetch` so concurrent post-merge updates are never lost.
  const now = deps.clock.now();
  const rawState = readRepoDeployState(queueRoot, loaded.repoKey);
  const state = rawState
    ? reconcileActiveDeployRun(queueRoot, rawState, isProcessAlive, now)
    : null;
  const activeLock = lockHolder(repoDeployLockPath(queueRoot, loaded.repoKey));
  if (state?.activeRun?.status === "running" || (activeLock && isProcessAlive(activeLock))) {
    return {
      ok: false,
      status: 409,
      error: `A deploy for ${loaded.repoKey} is already running${state?.activeRun ? ` (${state.activeRun.runId})` : ""}`,
    };
  }

  if (resolved.env === "prod") {
    const verdict = await evaluateProdGuard({
      primary: loaded.primary,
      targetSha: loaded.sha,
      targets: loaded.targets,
      testSha: state?.testSha,
      run: deps.run,
    });
    if (!verdict.allowed) {
      return {
        ok: false,
        status: 400,
        error: verdict.reason ?? "Prod deploy is ahead of Test",
      };
    }
  }

  const runId = `dep-${Date.now()}-${NodeCrypto.randomBytes(3).toString("hex")}`;
  const logPath = NodePath.join(repoDeployLogsDir(queueRoot, loaded.repoKey), `${runId}.log`);
  const preSpawnRun: RepoDeployRun = {
    runId,
    env: resolved.env,
    sha: loaded.sha,
    status: "running",
    startedAt: now,
    logPath,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.actor ? { actor: input.actor } : {}),
  };
  writeRepoDeployState(queueRoot, loaded.repoKey, {
    ...(state ?? { version: 1 as const, repo: loaded.repoKey, primary: loaded.primary }),
    primary: loaded.primary,
    activeRun: preSpawnRun,
  });

  let approvalFile: string | undefined;
  let approvalId: string | undefined;
  let spawned: { readonly pid: number | undefined };
  try {
    if (input.signApproval) {
      const signed = input.signApproval({
        repo: loaded.repoKey,
        env: resolved.env,
        commitSha: loaded.sha,
        threadId: input.threadId,
        approvedVia: input.actor || "t3-deploy-prompt",
      });
      if (!signed.ok) {
        const fresh = readRepoDeployState(queueRoot, loaded.repoKey);
        if (fresh?.activeRun?.runId === runId) {
          writeRepoDeployState(queueRoot, loaded.repoKey, { ...fresh, activeRun: null });
        }
        return { ok: false, status: 503, error: signed.error };
      }
      approvalId = signed.envelope.payload.approvalId;
      approvalFile = writeDeployApprovalFile(queueRoot, loaded.repoKey, runId, signed.envelope);
    }

    spawned = input.spawnDeploy
      ? input.spawnDeploy({
          queueRoot,
          primary: loaded.primary,
          env: resolved.env,
          sha: loaded.sha,
          runId,
          logPath,
          approvalFile,
          threadId: input.threadId,
          actor: input.actor,
        })
      : spawnDetachedDeployProcess({
          queueRoot,
          repoKey: loaded.repoKey,
          primary: loaded.primary,
          env: resolved.env,
          sha: loaded.sha,
          runId,
          logPath,
          approvalFile,
          threadId: input.threadId,
          actor: input.actor,
          spawnEnv: input.spawnEnv,
        });
  } catch (err) {
    recordDeploySpawnError({
      queueRoot,
      repoKey: loaded.repoKey,
      runId,
      logPath,
      approvalFile,
      err: err instanceof Error ? err : new Error(String(err)),
    });
    return {
      ok: false,
      status: 500,
      error: `Failed to start deploy process: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const holder =
    typeof spawned.pid === "number" && spawned.pid > 0
      ? { pid: spawned.pid, startTicks: processStartTicks(spawned.pid) }
      : undefined;
  if (holder) {
    // Re-read before recording holder PID so we never overwrite a child that already finished or took over.
    const afterSpawn = readRepoDeployState(queueRoot, loaded.repoKey);
    if (
      afterSpawn?.activeRun?.runId === runId &&
      afterSpawn.activeRun.status === "running" &&
      !afterSpawn.activeRun.holder
    ) {
      writeRepoDeployState(queueRoot, loaded.repoKey, {
        ...afterSpawn,
        activeRun: { ...afterSpawn.activeRun, holder },
      });
    }
  }

  return {
    ok: true,
    status: 200,
    data: {
      runId,
      repo: loaded.repoKey,
      env: resolved.env,
      sha: loaded.sha,
      logPath,
      ...(approvalId ? { approvalId } : {}),
      ...(holder
        ? {
            holderPid: holder.pid,
            ...(holder.startTicks ? { holderStartTicks: holder.startTicks } : {}),
          }
        : {}),
    },
  };
}
