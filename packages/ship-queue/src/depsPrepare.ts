// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { normalizeDepRepoKey, resolveSafeTmpDir } from "./depsEcosystems.ts";
import type { ExportPatchReceipt } from "./depsExportPatch.ts";
import { runRenovatePrepare } from "./depsRenovateRun.ts";
import { readRepoDependencyFilesAtRef, resolveRegisteredRepoPrimary } from "./depsRepoFiles.ts";
import { formatFailedAttemptRecovery } from "./depsRollback.ts";
import { SqliteDepsStore } from "./depsStore.ts";
import { DEP_REPORT_ID_RE, type DepReportRecord } from "./depsTypes.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import type { ProcessRunner } from "./types.ts";

const DEP_PREPARE_INFLIGHT_S = 3600;

export interface DepsPrepareResult {
  readonly ok: boolean;
  readonly skipped?: boolean | undefined;
  readonly skipReason?: string | undefined;
  readonly attemptId: string;
  readonly worktree?: string | undefined;
  readonly branch?: string | undefined;
  readonly error?: string | undefined;
}

export interface DepsPrepareOptions {
  readonly queueRoot: string;
  readonly nowEpochSec?: (() => number) | undefined;
  readonly run?: ProcessRunner | undefined;
  readonly renovateBin?: string | undefined;
  readonly shipQueueBin?: string | undefined;
  readonly isPidAlive?: ((pid: number) => boolean) | undefined;
  readonly runPrepare?:
    | ((input: {
        readonly primary: string;
        readonly repoSlug: string;
        readonly baseBranch: string;
        readonly report: DepReportRecord;
        readonly bundleDir: string;
      }) => Promise<ExportPatchReceipt>)
    | undefined;
}

function nowSec(fn?: () => number): number {
  return fn ? fn() : Math.floor(Date.now() / 1000);
}

function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function parseGitHubSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
      trimmed,
    );
  return match?.[1] ?? null;
}

async function resolveWorktreeRoot(
  run: ProcessRunner,
  primary: string,
  commit: string,
): Promise<string> {
  const conf = await run({
    command: "git",
    args: ["-C", primary, "show", `${commit}:.tree-guard.conf`],
    cwd: primary,
  });
  if (conf.exitCode === 0) {
    for (const line of conf.stdout.split("\n")) {
      const m = /^ship_worktree_root\s*=\s*(.+)$/.exec(line.trim());
      if (m?.[1] && NodePath.isAbsolute(m[1].trim())) {
        return m[1].trim();
      }
    }
  }
  const repoDirName = NodePath.basename(primary);
  const envDataRoot = process.env.SHIP_QUEUE_DATA_ROOT?.trim();
  if (envDataRoot && NodePath.isAbsolute(envDataRoot)) {
    return NodePath.join(envDataRoot, repoDirName);
  }
  return NodePath.join(resolveSafeTmpDir(), "ship-queue-deps-worktrees", repoDirName);
}

async function cleanupWorktreeAndBranch(
  run: ProcessRunner,
  primary: string,
  worktree: string | null,
  branch: string | null,
): Promise<void> {
  if (worktree) {
    await run({
      command: "git",
      args: ["-C", primary, "worktree", "remove", "--force", worktree],
      cwd: primary,
    }).catch(() => undefined);
    if (NodeFS.existsSync(worktree)) {
      NodeFS.rmSync(worktree, { recursive: true, force: true });
    }
  }
  if (branch) {
    await run({
      command: "git",
      args: ["-C", primary, "branch", "-D", branch],
      cwd: primary,
    }).catch(() => undefined);
  }
}

export async function prepareApprovedDepAttempt(
  options: DepsPrepareOptions,
  attemptId: string,
): Promise<DepsPrepareResult> {
  if (!DEP_REPORT_ID_RE.test(attemptId)) {
    return { ok: false, attemptId, error: "Invalid attempt ID" };
  }
  const [rawRepo = "", token = ""] = attemptId.split(":", 2);
  const repo = normalizeDepRepoKey(rawRepo);
  const now = nowSec(options.nowEpochSec);
  const run = options.run ?? nodeProcessRunner;
  const isAlive = options.isPidAlive ?? defaultPidAlive;

  const claimStore = new SqliteDepsStore(options.queueRoot);
  let report: DepReportRecord | null = null;
  let skipReason: string | undefined;
  try {
    report = claimStore.runInImmediateTransaction(() => {
      const state = claimStore.getRepoState(repo);
      const attempt = state?.attempt;
      if (!state || !attempt || attempt.id !== attemptId) {
        skipReason = "unknown attempt";
        return null;
      }
      if (attempt.status !== "preparing") {
        skipReason =
          attempt.status === "failed"
            ? formatFailedAttemptRecovery({
                repo,
                attemptId: attempt.id,
                reportId: state.report?.id ?? attempt.report.id,
                error: attempt.error,
              })
            : `attempt status is '${attempt.status}'`;
        return null;
      }
      const claimFresh =
        attempt.claimedAt !== undefined && attempt.claimedAt > now - DEP_PREPARE_INFLIGHT_S;
      if (claimFresh && attempt.claimPid !== undefined && isAlive(attempt.claimPid)) {
        skipReason = `already preparing (pid ${attempt.claimPid})`;
        return null;
      }
      claimStore.saveRepoState(
        {
          ...state,
          attempt: {
            ...attempt,
            claimPid: process.pid,
            claimedAt: now,
          },
        },
        now,
      );
      return attempt.report;
    });
  } finally {
    claimStore.close();
  }
  if (!report) {
    return { ok: true, skipped: true, ...(skipReason ? { skipReason } : {}), attemptId };
  }

  const bundleDir = NodePath.join(
    options.queueRoot,
    "dependencies",
    repo,
    "attempts",
    token,
    "bundle",
  );
  let primary: string | null = null;
  let createdWorktree: string | null = null;
  let createdBranch: string | null = null;
  try {
    primary = resolveRegisteredRepoPrimary(options.queueRoot, repo);
    if (!primary) throw new Error(`repository '${repo}' has no registered primary checkout`);
    const remote = await run({
      command: "git",
      args: ["-C", primary, "remote", "get-url", "origin"],
      cwd: primary,
    });
    const repoSlug = parseGitHubSlug(remote.stdout) ?? repo.replace("_", "/");
    const symRef = await run({
      command: "git",
      args: ["-C", primary, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
      cwd: primary,
    });
    const baseBranch =
      symRef.exitCode === 0 && symRef.stdout.trim().startsWith("origin/")
        ? symRef.stdout.trim().slice("origin/".length)
        : "main";
    const receipt = options.runPrepare
      ? await options.runPrepare({ primary, repoSlug, baseBranch, report, bundleDir })
      : await runRenovatePrepare({
          queueRoot: options.queueRoot,
          primary,
          repoSlug,
          baseBranch,
          report,
          bundleDir,
          renovateBin: options.renovateBin,
          shipQueueBin: options.shipQueueBin,
          run,
        });

    const patchPath = NodePath.join(bundleDir, "changes.patch");
    if (!NodeFS.existsSync(patchPath)) {
      throw new Error("prepared bundle is missing changes.patch");
    }
    await run({
      command: "git",
      args: ["-C", primary, "fetch", "--no-tags", "--quiet", "origin", baseBranch],
      cwd: primary,
      timeoutMs: 60_000,
    }).catch(() => undefined);
    const hasBase = await run({
      command: "git",
      args: ["-C", primary, "cat-file", "-e", `${receipt.base}^{commit}`],
      cwd: primary,
    });
    if (hasBase.exitCode !== 0) {
      await run({
        command: "git",
        args: ["-C", primary, "fetch", "--no-tags", "--quiet", "origin", receipt.base],
        cwd: primary,
        timeoutMs: 60_000,
      }).catch(() => undefined);
    }

    const worktreeRoot = await resolveWorktreeRoot(run, primary, receipt.base);
    NodeFS.mkdirSync(worktreeRoot, { recursive: true });
    const branch = `deps-${token}`;
    const worktree = NodePath.join(worktreeRoot, branch);
    const addWt = await run({
      command: "git",
      args: ["-C", primary, "worktree", "add", "-b", branch, worktree, receipt.base],
      cwd: primary,
    });
    if (addWt.exitCode !== 0) {
      throw new Error(addWt.stderr.trim() || `git worktree add failed for ${branch}`);
    }
    createdWorktree = worktree;
    createdBranch = branch;

    const checkPatch = await run({
      command: "git",
      args: ["-C", worktree, "apply", "--check", patchPath],
      cwd: worktree,
    });
    if (checkPatch.exitCode !== 0) {
      throw new Error(checkPatch.stderr.trim() || "prepared patch failed git apply --check");
    }
    const applyPatch = await run({
      command: "git",
      args: ["-C", worktree, "apply", patchPath],
      cwd: worktree,
    });
    if (applyPatch.exitCode !== 0) {
      throw new Error(applyPatch.stderr.trim() || "prepared patch failed git apply");
    }
    const baseFiles = await readRepoDependencyFilesAtRef({
      repoDir: worktree,
      ref: "HEAD",
      run,
    });
    const expected = { ...baseFiles.files, ...receipt.files };
    const commitStore = new SqliteDepsStore(options.queueRoot);
    try {
      const done = commitStore.runInImmediateTransaction(() => {
        const latest = commitStore.getRepoState(repo);
        if (
          !latest?.attempt ||
          latest.attempt.id !== attemptId ||
          latest.attempt.status !== "preparing"
        ) {
          return false;
        }
        const { claimPid: _p, claimedAt: _c, ...restAttempt } = latest.attempt;
        commitStore.saveRepoState(
          {
            ...latest,
            attempt: {
              ...restAttempt,
              status: "ready",
              worktree,
              branch,
              expected,
            },
          },
          nowSec(options.nowEpochSec),
        );
        return true;
      });
      if (!done) {
        await cleanupWorktreeAndBranch(run, primary, createdWorktree, createdBranch);
        return { ok: false, attemptId, error: "attempt was cancelled during preparation" };
      }
    } finally {
      commitStore.close();
    }
    return { ok: true, attemptId, worktree, branch };
  } catch (err) {
    if (primary && (createdWorktree || createdBranch)) {
      await cleanupWorktreeAndBranch(run, primary, createdWorktree, createdBranch);
    }
    const message = err instanceof Error ? err.message : String(err);
    const errStore = new SqliteDepsStore(options.queueRoot);
    try {
      errStore.runInImmediateTransaction(() => {
        const latest = errStore.getRepoState(repo);
        if (latest?.attempt?.id === attemptId && latest.attempt.status === "preparing") {
          const { claimPid: _p, claimedAt: _c, ...restAttempt } = latest.attempt;
          errStore.saveRepoState(
            {
              ...latest,
              attempt: {
                ...restAttempt,
                status: "failed",
                error: message,
              },
            },
            now,
          );
        }
      });
    } finally {
      errStore.close();
    }
    return { ok: false, attemptId, error: message };
  }
}

export async function processPendingDepAttempts(options: DepsPrepareOptions): Promise<{
  readonly prepared: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
}> {
  const prepared: string[] = [];
  const failed: string[] = [];
  const now = nowSec(options.nowEpochSec);
  const isAlive = options.isPidAlive ?? defaultPidAlive;
  const pendingIds: string[] = [];
  const store = new SqliteDepsStore(options.queueRoot);
  try {
    for (const state of store.listRepoStates(now)) {
      const attempt = state.attempt;
      if (attempt?.status !== "preparing") continue;
      const claimFresh =
        attempt.claimedAt !== undefined && attempt.claimedAt > now - DEP_PREPARE_INFLIGHT_S;
      if (claimFresh && attempt.claimPid !== undefined && isAlive(attempt.claimPid)) continue;
      pendingIds.push(attempt.id);
    }
  } finally {
    store.close();
  }
  for (const attemptId of pendingIds) {
    const res = await prepareApprovedDepAttempt(options, attemptId);
    if (res.skipped) continue;
    if (res.ok) prepared.push(attemptId);
    else failed.push(attemptId);
  }
  return { prepared, failed };
}
