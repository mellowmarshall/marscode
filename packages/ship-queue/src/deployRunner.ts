// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Executes repo-declared deploy targets under a dedicated deploy lock from a clean detached origin/main worktree.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import type { SubcommandIo } from "./cliSubcommands.ts";
import {
  finalizeDeployState,
  loadDeployRepo,
  prepareCleanDeployWorktree,
  resolveDeployTargetEnv,
  updateStateAfterStep,
  verifyDeployApprovalForRun,
  type DeployRepo,
} from "./deployCheckout.ts";
import { claimDeployLane, releaseDeployLane } from "./deployLane.ts";
import {
  cleanupManagedDeployApprovalFile,
  evaluateProdGuard,
  failPrestartedDeployRun,
  readRepoDeployState,
  repoDeployLockPath,
  repoDeployLogsDir,
  repoDeployStateDir,
  repoDeployWorktreePath,
  sweepExpiredDeployApprovalFiles,
  writeRepoDeployState,
  type DeployEnvTarget,
  type RepoDeployRun,
} from "./deployState.ts";
import { defaultPassDeps, runPass } from "./passCli.ts";
import { runPassRun } from "./passRun.ts";
import { PassRefusal } from "./passTypes.ts";
import { resolveStepArgv } from "./stepRunner.ts";
import { buildToolchainEnv } from "./toolchainEnv.ts";
import type { ShipQueueDeps } from "./types.ts";

export { loadDeployRepo, prepareCleanDeployWorktree, resolveDeployTargetEnv, type DeployRepo };

export interface ExecuteDeployInput {
  readonly root: string;
  readonly where: string;
  readonly env?: DeployEnvTarget | undefined;
  readonly expectedSha?: string | undefined;
  readonly runId?: string | undefined;
  readonly logFile?: string | undefined;
  readonly approvalFile?: string | undefined;
  /** When running inside the multi-repo worker, anchor the broker deploy grant to the spawned deploy child PID. */
  readonly anchorChildToBroker?: boolean | undefined;
  readonly threadId?: string | undefined;
  readonly actor?: string | undefined;
  readonly io: SubcommandIo;
  readonly deps: ShipQueueDeps;
}

export interface ExecuteDeployResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly runId?: string | undefined;
  readonly repo?: string | undefined;
  readonly env?: DeployEnvTarget | undefined;
  readonly sha?: string | undefined;
  readonly logPath?: string | undefined;
  readonly error?: string | undefined;
}

function appendLogText(logPath: string | undefined, text: string): void {
  if (!logPath || !text) return;
  NodeFS.mkdirSync(NodePath.dirname(logPath), { recursive: true });
  NodeFS.appendFileSync(logPath, text, "utf8");
}

async function runDeployStepCommand(input: {
  readonly repo: DeployRepo;
  readonly root: string;
  readonly deployTree: string;
  readonly cmdline: string;
  readonly targetEnv: "default" | "test" | "prod" | "socials";
  readonly logFile?: string | undefined;
  readonly approvalFile?: string | undefined;
  readonly onDeployChildSpawned?:
    | ((input: { readonly repo: string; readonly childPid: number }) => Promise<void> | void)
    | undefined;
  readonly io: SubcommandIo;
}): Promise<number> {
  const resolved = resolveStepArgv(input.deployTree, input.cmdline);
  if (!resolved.ok) {
    const msg = `ship-queue: ${resolved.error}\n`;
    input.io.stderr(msg);
    appendLogText(input.logFile, msg);
    return 1;
  }
  const { decl, repoKey } = input.repo;
  const state = repoDeployStateDir(input.root, repoKey);
  NodeFS.mkdirSync(state, { recursive: true });
  const dataRoot = input.io.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "";
  const env: Record<string, string | undefined> = {
    ...buildToolchainEnv({ ...process.env, ...input.io.env }, { dataRoot: dataRoot || undefined }),
    SHIP_QUEUE_ROOT: input.root,
    SHIP_QUEUE_JOB: "deploy",
    SHIP_QUEUE_REPO: decl.repo,
    SHIP_QUEUE_PRIMARY: input.repo.primary,
    SHIP_QUEUE_BASE_REF: decl.baseRef || input.repo.ref,
    SHIP_QUEUE_BASE_SHA: input.repo.sha,
    SHIP_QUEUE_GH_REPO: decl.ghRepo,
    SHIP_QUEUE_BASE_TREE: input.deployTree,
    SHIP_QUEUE_DEPLOY_TREE: input.deployTree,
    SHIP_QUEUE_DEPLOY_ENV: input.targetEnv,
    SHIP_QUEUE_DEPLOY_SHA: input.repo.sha,
    SHIP_QUEUE_DEPLOY_APPROVAL_FILE: input.approvalFile?.trim() ?? "",
    SHIP_QUEUE_STATE: state,
    SHIP_QUEUE_WORKTREE: "",
    SHIP_QUEUE_BRANCH: "",
  };
  delete env.HOST_GUARDS_TEST;
  const [command, ...args] = resolved.argv;
  let logFd: number | undefined;
  try {
    if (input.logFile) {
      NodeFS.mkdirSync(NodePath.dirname(input.logFile), { recursive: true });
      logFd = NodeFS.openSync(input.logFile, "a", 0o600);
    }
    return await new Promise<number>((resolve) => {
      const useAnchorBarrier = Boolean(input.onDeployChildSpawned) && NodeFS.existsSync("/bin/sh");
      const spawnCmd = useAnchorBarrier ? "/bin/sh" : command!;
      const spawnArgs = useAnchorBarrier
        ? ["-c", 'IFS= read -r _ <&3 || true; exec 3<&-; exec "$@"', "_", command!, ...args]
        : args;
      const baseStdio: Array<NodeChildProcess.IOType | number> =
        logFd !== undefined ? ["ignore", logFd, logFd] : ["inherit", "inherit", "inherit"];
      const child = NodeChildProcess.spawn(spawnCmd, spawnArgs, {
        cwd: input.deployTree,
        stdio: useAnchorBarrier ? [...baseStdio, "pipe"] : baseStdio,
        env,
      });
      if (useAnchorBarrier) {
        const gate = child.stdio[3] as NodeStream.Writable | null | undefined;
        gate?.on("error", () => {});
        const releaseGate = () => {
          try {
            gate?.end("\n");
          } catch {
            // ignore EPIPE if child exited early
          }
        };
        if (child.pid && child.pid > 1) {
          void Promise.resolve(input.onDeployChildSpawned!({ repo: repoKey, childPid: child.pid }))
            .catch(() => {})
            .finally(releaseGate);
        } else {
          releaseGate();
        }
      }
      let settled = false;
      const done = (code: number) => {
        if (settled) return;
        settled = true;
        resolve(code);
      };
      child.once("error", (err) => {
        const msg = `ship-queue: cannot run ${input.cmdline}: ${err.message}\n`;
        input.io.stderr(msg);
        appendLogText(input.logFile, msg);
        done(127);
      });
      child.once("close", (code, signal) => {
        done(code ?? (signal ? 128 : 1));
      });
    });
  } finally {
    if (logFd !== undefined) NodeFS.closeSync(logFd);
  }
}

async function runDeployGateIfDeclared(input: {
  readonly root: string;
  readonly repo: DeployRepo;
  readonly deployTree: string;
  readonly io: SubcommandIo;
  readonly deps: ShipQueueDeps;
}): Promise<number> {
  const { decl } = input.repo;
  if (!decl.deployGate.trim()) return 0;
  const ctx = {
    root: input.root,
    io: input.io,
    deps: input.deps,
    pass: defaultPassDeps(input.io, input.deps),
  };
  try {
    if (
      decl.passStages.includes("deploy") &&
      (await runPass(ctx, ["query", "deploy", input.deployTree])) === 0
    ) {
      return 0;
    }
    return await runPassRun(ctx, false, "deploy", input.deployTree, "", { gateOnly: true });
  } catch (err) {
    if (!(err instanceof PassRefusal)) throw err;
    input.io.stderr(`ship-queue: ${err.message}\n`);
    return 1;
  }
}

export async function executeRepoDeploy(input: ExecuteDeployInput): Promise<ExecuteDeployResult> {
  const earlyFail = (
    error: string,
    exitCode: number,
    meta?: {
      readonly repo?: string | undefined;
      readonly env?: DeployEnvTarget | undefined;
      readonly sha?: string | undefined;
    },
  ): ExecuteDeployResult => {
    input.io.stderr(`ship-queue: ${error}\n`);
    cleanupManagedDeployApprovalFile(input.root, meta?.repo, input.approvalFile);
    failPrestartedDeployRun({
      root: input.root,
      repoKey: meta?.repo,
      runId: input.runId,
      logFile: input.logFile,
      exitCode,
      error,
      now: input.deps.clock.now(),
    });
    return {
      ok: false,
      exitCode,
      ...(meta?.repo ? { repo: meta.repo } : {}),
      ...(meta?.env ? { env: meta.env } : {}),
      ...(meta?.sha ? { sha: meta.sha } : {}),
      error,
    };
  };

  const loaded = await loadDeployRepo(input.root, input.where, input.deps);
  if (typeof loaded === "string") return earlyFail(loaded, 1);

  const resolved = resolveDeployTargetEnv(
    loaded.targets,
    input.env,
    loaded.decl.repo || loaded.primary,
  );
  if (!resolved.ok) return earlyFail(resolved.error, 1, { repo: loaded.repoKey, sha: loaded.sha });

  if (input.expectedSha && loaded.sha !== input.expectedSha) {
    const error = `${loaded.ref} moved from ${input.expectedSha.slice(0, 7)} to ${loaded.sha.slice(0, 7)}; refresh before deploying`;
    return earlyFail(error, 1, { repo: loaded.repoKey, env: resolved.env, sha: loaded.sha });
  }

  const verified = verifyDeployApprovalForRun({
    approvalFile: input.approvalFile,
    repo: loaded.repoKey,
    env: resolved.env,
    commitSha: loaded.sha,
    pubkeyPath: input.deps.deployApprovalPubkeyPath,
    clockNowIso: input.deps.clock.now(),
  });
  if (!verified.ok) {
    return earlyFail(verified.error, 1, {
      repo: loaded.repoKey,
      env: resolved.env,
      sha: loaded.sha,
    });
  }

  const lockPath = repoDeployLockPath(input.root, loaded.repoKey);
  if (!claimDeployLane(lockPath, input.deps.self, input.deps.isProcessAlive)) {
    return earlyFail(`a deploy for ${loaded.repoKey} is already running`, 75, {
      repo: loaded.repoKey,
      env: resolved.env,
      sha: loaded.sha,
    });
  }

  const runId =
    input.runId?.trim() || `dep-${Date.now()}-${NodeCrypto.randomBytes(3).toString("hex")}`;
  const logPath =
    input.logFile?.trim() ||
    NodePath.join(repoDeployLogsDir(input.root, loaded.repoKey), `${runId}.log`);
  const startedAt = input.deps.clock.now();
  const runRecord: RepoDeployRun = {
    runId,
    env: resolved.env,
    sha: loaded.sha,
    status: "running",
    startedAt,
    logPath,
    holder: input.deps.self,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.actor ? { actor: input.actor } : {}),
  };

  try {
    const existing = readRepoDeployState(input.root, loaded.repoKey);
    if (resolved.env === "prod") {
      const verdict = await evaluateProdGuard({
        primary: loaded.primary,
        targetSha: loaded.sha,
        targets: loaded.targets,
        testSha: existing?.testSha,
        run: input.deps.run,
      });
      if (!verdict.allowed) {
        return earlyFail(verdict.reason ?? "prod deploy is ahead of test", 1, {
          repo: loaded.repoKey,
          env: resolved.env,
          sha: loaded.sha,
        });
      }
    }

    writeRepoDeployState(input.root, loaded.repoKey, {
      ...(existing ?? { version: 1 as const, repo: loaded.repoKey, primary: loaded.primary }),
      primary: loaded.primary,
      activeRun: runRecord,
    });

    const deployTree = repoDeployWorktreePath(input.root, loaded.repoKey);
    const prepared = await prepareCleanDeployWorktree({
      run: input.deps.run,
      primary: loaded.primary,
      sha: loaded.sha,
      deployTree,
    });
    if (!prepared.ok) {
      input.io.stderr(`ship-queue: ${prepared.error}\n`);
      appendLogText(input.logFile, `ship-queue: ${prepared.error}\n`);
      finalizeDeployState({
        root: input.root,
        repo: loaded,
        runRecord,
        ok: false,
        exitCode: 1,
        error: prepared.error,
        now: input.deps.clock.now(),
      });
      return {
        ok: false,
        exitCode: 1,
        runId,
        repo: loaded.repoKey,
        env: resolved.env,
        sha: loaded.sha,
        logPath,
        error: prepared.error,
      };
    }

    const gate =
      resolved.env === "socials"
        ? 0
        : await runDeployGateIfDeclared({
            root: input.root,
            repo: loaded,
            deployTree,
            io: input.io,
            deps: input.deps,
          });
    if (gate !== 0) {
      const error = `the deploy gate of ${loaded.decl.repo || loaded.primary} failed; nothing was deployed`;
      input.io.stderr(`ship-queue: ${error}\n`);
      appendLogText(input.logFile, `ship-queue: ${error}\n`);
      finalizeDeployState({
        root: input.root,
        repo: loaded,
        runRecord,
        ok: false,
        exitCode: gate,
        error,
        now: input.deps.clock.now(),
      });
      return {
        ok: false,
        exitCode: gate,
        runId,
        repo: loaded.repoKey,
        env: resolved.env,
        sha: loaded.sha,
        logPath,
        error,
      };
    }

    const testCmd = loaded.decl.deployTest.trim() || loaded.decl.postMerge.trim();
    const phases: ReadonlyArray<{
      readonly env: "default" | "test" | "prod" | "socials";
      readonly cmdline: string;
    }> =
      resolved.env === "both"
        ? [
            { env: "test", cmdline: testCmd },
            { env: "prod", cmdline: loaded.decl.deployProd.trim() },
          ]
        : resolved.env === "default_and_socials"
          ? [
              { env: "default", cmdline: loaded.decl.deploy.trim() },
              { env: "socials", cmdline: loaded.decl.deploySocials.trim() },
            ]
          : resolved.env === "test"
            ? [{ env: "test", cmdline: testCmd }]
            : resolved.env === "prod"
              ? [{ env: "prod", cmdline: loaded.decl.deployProd.trim() }]
              : resolved.env === "socials"
                ? [{ env: "socials", cmdline: loaded.decl.deploySocials.trim() }]
                : [{ env: "default", cmdline: loaded.decl.deploy.trim() }];

    for (const phase of phases) {
      appendLogText(
        input.logFile,
        `=== ship-queue deploy ${loaded.repoKey} env=${phase.env} sha=${loaded.sha.slice(0, 12)} ===\n`,
      );
      const exitCode = await runDeployStepCommand({
        repo: loaded,
        root: input.root,
        deployTree,
        cmdline: phase.cmdline,
        targetEnv: phase.env,
        logFile: input.logFile,
        approvalFile: input.approvalFile,
        ...(input.anchorChildToBroker && input.deps.onDeployChildSpawned
          ? { onDeployChildSpawned: input.deps.onDeployChildSpawned }
          : {}),
        io: input.io,
      });
      if (exitCode !== 0) {
        const skippedSuffix =
          resolved.env === "both" && phase.env === "test"
            ? " (prod skipped)"
            : resolved.env === "default_and_socials" && phase.env === "default"
              ? " (socials skipped)"
              : "";
        const error = `${phase.env} deploy exited ${exitCode}${skippedSuffix}`;
        finalizeDeployState({
          root: input.root,
          repo: loaded,
          runRecord,
          ok: false,
          exitCode,
          error,
          now: input.deps.clock.now(),
        });
        return {
          ok: false,
          exitCode,
          runId,
          repo: loaded.repoKey,
          env: resolved.env,
          sha: loaded.sha,
          logPath,
          error,
        };
      }
      updateStateAfterStep({
        root: input.root,
        repo: loaded,
        stepEnv: phase.env,
        now: input.deps.clock.now(),
      });
    }

    finalizeDeployState({
      root: input.root,
      repo: loaded,
      runRecord,
      ok: true,
      exitCode: 0,
      now: input.deps.clock.now(),
    });
    return {
      ok: true,
      exitCode: 0,
      runId,
      repo: loaded.repoKey,
      env: resolved.env,
      sha: loaded.sha,
      logPath,
    };
  } finally {
    cleanupManagedDeployApprovalFile(input.root, loaded.repoKey, input.approvalFile);
    sweepExpiredDeployApprovalFiles(input.root, loaded.repoKey);
    releaseDeployLane(lockPath, input.deps.self);
  }
}
