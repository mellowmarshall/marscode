// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Single-pass non-blocking Renovate auto-updater: runs once per repo on cadence, submits mature >=7-day updates, backs off silently on failure.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { defaultDeps } from "./cli.ts";
import { normalizeDepRepoKey, resolveSafeTmpDir } from "./depsEcosystems.ts";
import {
  formatReceiptCommitMessage,
  readAppliedWorktreePaths,
  verifyAppliedWorktreeMatchesReceipt,
  verifyExportedPatchDigest,
} from "./depsExportPatch.ts";
import {
  cleanGitProcessEnv,
  defaultLaunchAutoDepsWorker,
  runSinglePassRenovate,
  type SinglePassRenovateResult,
} from "./depsRenovateRunner.ts";
import {
  cleanupWorktreeAndBranch,
  parseGitHubSlug,
  readRepoDependencyFilesAtRef,
  resolveBaseBranchAndWorktreeRoot,
  resolveRegisteredRepoPrimary,
} from "./depsRepoFiles.ts";
import { isEnded, listJobIds, readJob } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { currentProcessIdentity, isProcessAlive } from "./processIdentity.ts";
import { claimLock, releaseLock } from "./processLocks.ts";
import { discoverRegisteredRepos } from "./repoRequirements.ts";
import { submitJob } from "./submit.ts";
import type { ProcessRunner, ShipQueueDeps } from "./types.ts";

const DEP_CHECK_INTERVAL_S = 20 * 3600;
const DEP_FAILED_BACKOFF_S = 7 * 24 * 3600;
const AUTO_STATE_FILENAME = "auto-state.json";
const AUTO_LOCK_FILENAME = "auto-update.lock.json";

export type RepoAutoDepStatus = "clean" | "submitted" | "skipped_backoff" | "failed" | "error";

export interface RepoAutoDepState {
  readonly lastRunAt: number;
  readonly lastStatus: RepoAutoDepStatus;
  readonly lastJobId?: string | undefined;
  readonly lastDiffSha?: string | undefined;
  readonly failedDiffSha?: string | undefined;
  readonly failedAt?: number | undefined;
  readonly failedReason?: string | undefined;
  readonly lastError?: string | undefined;
}

export interface AutoDepsStateFile {
  readonly version: 1;
  readonly repos: Record<string, RepoAutoDepState>;
}

export interface DepsAutoUpdateOptions {
  readonly queueRoot: string;
  readonly nowEpochSec?: (() => number) | undefined;
  readonly maxActiveAutoUpdates?: number | undefined;
  readonly run?: ProcessRunner | undefined;
  readonly shipDeps?: ShipQueueDeps | undefined;
  readonly renovateBin?: string | undefined;
  readonly shipQueueBin?: string | undefined;
  readonly launchWorker?: ((queueRoot: string, jobId: string) => void) | undefined;
  readonly runRenovate?:
    | ((input: {
        readonly queueRoot: string;
        readonly primary: string;
        readonly repoKey: string;
        readonly repoSlug: string;
        readonly baseBranch: string;
        readonly paths: ReadonlyArray<string>;
        readonly pinsText?: string | undefined;
        readonly patchedPackages?: ReadonlyArray<string> | undefined;
      }) => Promise<SinglePassRenovateResult>)
    | undefined;
}

export interface RepoAutoDepOutcome {
  readonly repo: string;
  readonly status: RepoAutoDepStatus | "skipped";
  readonly jobId?: string | undefined;
  readonly error?: string | undefined;
}

const inFlightRoots = new Set<string>();

function nowSec(fn?: () => number): number {
  return fn ? fn() : Math.floor(Date.now() / 1000);
}

function autoStatePath(queueRoot: string): string {
  return NodePath.join(queueRoot, "dependencies", AUTO_STATE_FILENAME);
}

function autoLockPath(queueRoot: string): string {
  return NodePath.join(queueRoot, "dependencies", AUTO_LOCK_FILENAME);
}

export function readAutoDepsState(queueRoot: string): AutoDepsStateFile {
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(autoStatePath(queueRoot), "utf8")) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as { version?: unknown }).version === 1 &&
      typeof (parsed as { repos?: unknown }).repos === "object" &&
      (parsed as { repos?: unknown }).repos !== null
    ) {
      return {
        version: 1,
        repos: { ...(parsed as { repos: Record<string, RepoAutoDepState> }).repos },
      };
    }
  } catch {
    // Missing or unreadable state starts fresh.
  }
  return { version: 1, repos: {} };
}

function writeAutoDepsState(queueRoot: string, state: AutoDepsStateFile): void {
  const dir = NodePath.join(queueRoot, "dependencies");
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = autoStatePath(queueRoot);
  const tmp = `${filePath}.${process.pid}.tmp`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(tmp, filePath);
}

async function withAutoDepsLock<T>(
  queueRoot: string,
  fn: () => Promise<T>,
): Promise<{ readonly acquired: true; readonly value: T } | { readonly acquired: false }> {
  const rootKey = NodePath.resolve(queueRoot);
  if (inFlightRoots.has(rootKey)) return { acquired: false };
  const self = currentProcessIdentity();
  const lockPath = autoLockPath(queueRoot);
  if (!claimLock(lockPath, self, isProcessAlive)) return { acquired: false };
  inFlightRoots.add(rootKey);
  try {
    return { acquired: true, value: await fn() };
  } finally {
    inFlightRoots.delete(rootKey);
    releaseLock(lockPath, self);
  }
}

function openShipJobsByRepo(queueRoot: string): {
  readonly reposWithOpenJob: ReadonlySet<string>;
  readonly activeAutoJobs: number;
} {
  const reposWithOpenJob = new Set<string>();
  let activeAutoJobs = 0;
  for (const id of listJobIds(queueRoot, { open: true })) {
    const job = readJob(queueRoot, id);
    if (!job || isEnded(job)) continue;
    reposWithOpenJob.add(normalizeDepRepoKey(job.repo));
    if (job.auto_deps) activeAutoJobs += 1;
  }
  return { reposWithOpenJob, activeAutoJobs };
}

async function reconcileEndedAutoDepJobs(
  queueRoot: string,
  now: number,
  run: ProcessRunner,
): Promise<AutoDepsStateFile> {
  const state = readAutoDepsState(queueRoot);
  let changed = false;
  for (const [repoKey, entry] of Object.entries(state.repos)) {
    if (entry.lastStatus !== "submitted" || !entry.lastJobId) continue;
    const job = readJob(queueRoot, entry.lastJobId);
    if (job && !isEnded(job)) continue;
    changed = true;
    if (job?.state === "done") {
      state.repos[repoKey] = {
        lastRunAt: entry.lastRunAt,
        lastStatus: "clean",
        lastJobId: entry.lastJobId,
        lastDiffSha: entry.lastDiffSha,
      };
    } else {
      if (job) {
        const primary = resolveRegisteredRepoPrimary(queueRoot, repoKey);
        await cleanupWorktreeAndBranch(run, primary, job.worktree, job.branch);
      }
      const failReason = job?.reason ?? "job record missing";
      state.repos[repoKey] = {
        lastRunAt: entry.lastRunAt,
        lastStatus: "failed",
        lastJobId: entry.lastJobId,
        lastDiffSha: entry.lastDiffSha,
        failedDiffSha: entry.lastDiffSha,
        failedAt: now,
        failedReason: failReason,
        lastError: failReason,
      };
    }
  }
  if (changed) writeAutoDepsState(queueRoot, state);
  return state;
}

async function runRepoDepAutoUpdateUnlocked(
  options: DepsAutoUpdateOptions,
  rawRepo: string,
): Promise<RepoAutoDepOutcome> {
  const repoKey = normalizeDepRepoKey(rawRepo);
  const now = nowSec(options.nowEpochSec);
  const run = options.run ?? nodeProcessRunner;
  const state = await reconcileEndedAutoDepJobs(options.queueRoot, now, run);
  const { reposWithOpenJob } = openShipJobsByRepo(options.queueRoot);
  if (reposWithOpenJob.has(repoKey)) {
    return { repo: repoKey, status: "skipped" };
  }
  const existingEntry = state.repos[repoKey];
  if (existingEntry?.lastStatus === "submitted" && existingEntry.lastJobId) {
    const existingJob = readJob(options.queueRoot, existingEntry.lastJobId);
    if (existingJob && !isEnded(existingJob)) {
      return { repo: repoKey, status: "skipped" };
    }
  }
  const primary = resolveRegisteredRepoPrimary(options.queueRoot, repoKey);
  if (!primary) {
    return { repo: repoKey, status: "error", error: `repository '${repoKey}' is not registered` };
  }

  let worktree: string | undefined;
  let branch: string | undefined;
  let submittedJobId: string;
  let submittedPatchSha: string;
  try {
    const remote = await run({
      command: "git",
      args: ["-C", primary, "remote", "get-url", "origin"],
      cwd: primary,
    });
    const repoSlug = remote.exitCode === 0 ? parseGitHubSlug(remote.stdout) : null;
    if (!repoSlug) throw new Error(`repository '${repoKey}' has no GitHub origin remote`);
    const { baseBranch, worktreeRoot } = await resolveBaseBranchAndWorktreeRoot(run, primary);
    const fetch1 = await run({
      command: "git",
      args: ["-C", primary, "fetch", "origin", baseBranch],
      cwd: primary,
      timeoutMs: 60_000,
    });
    if (fetch1.exitCode !== 0) {
      throw new Error(fetch1.stderr.trim() || `git fetch origin ${baseBranch} failed`);
    }
    const tracked = await readRepoDependencyFilesAtRef({
      repoDir: primary,
      ref: `origin/${baseBranch}`,
      run,
    });
    if (tracked.paths.length === 0) {
      state.repos[repoKey] = { ...state.repos[repoKey], lastRunAt: now, lastStatus: "clean" };
      writeAutoDepsState(options.queueRoot, state);
      return { repo: repoKey, status: "clean" };
    }

    const result = options.runRenovate
      ? await options.runRenovate({
          queueRoot: options.queueRoot,
          primary,
          repoKey,
          repoSlug,
          baseBranch,
          paths: tracked.paths,
          pinsText: tracked.pinsText,
          patchedPackages: tracked.patchedPackages,
        })
      : await runSinglePassRenovate({
          queueRoot: options.queueRoot,
          repoKey,
          repoSlug,
          baseBranch,
          paths: tracked.paths,
          pinsText: tracked.pinsText,
          patchedPackages: tracked.patchedPackages,
          renovateBin: options.renovateBin,
          shipQueueBin: options.shipQueueBin,
          run,
        });

    if (result.kind === "clean") {
      state.repos[repoKey] = {
        ...state.repos[repoKey],
        lastRunAt: now,
        lastStatus: "clean",
        lastError: undefined,
      };
      writeAutoDepsState(options.queueRoot, state);
      return { repo: repoKey, status: "clean" };
    }

    verifyExportedPatchDigest(result.patchBytes, result.receipt);

    if (openShipJobsByRepo(options.queueRoot).reposWithOpenJob.has(repoKey)) {
      return { repo: repoKey, status: "skipped" };
    }

    const prev = state.repos[repoKey];
    const prevFailureReason = prev?.failedReason ?? prev?.lastError;
    if (
      prev?.failedDiffSha === result.receipt.patch &&
      prev.failedAt !== undefined &&
      prev.failedAt > now - DEP_FAILED_BACKOFF_S &&
      prevFailureReason !== "challenged"
    ) {
      state.repos[repoKey] = {
        ...prev,
        lastRunAt: now,
        lastStatus: "skipped_backoff",
        lastError: prevFailureReason,
      };
      writeAutoDepsState(options.queueRoot, state);
      return { repo: repoKey, status: "skipped_backoff" };
    }

    const hasBase = await run({
      command: "git",
      args: ["-C", primary, "cat-file", "-e", `${result.receipt.base}^{commit}`],
      cwd: primary,
    });
    if (hasBase.exitCode !== 0) {
      const fetch2 = await run({
        command: "git",
        args: ["-C", primary, "fetch", "origin", baseBranch],
        cwd: primary,
        timeoutMs: 60_000,
      });
      if (fetch2.exitCode !== 0) {
        throw new Error(fetch2.stderr.trim() || `git fetch origin ${baseBranch} failed`);
      }
    }

    const shortHash = result.receipt.patch.slice(0, 16);
    branch = `deps-${shortHash}`;
    worktree = NodePath.join(worktreeRoot, branch);
    await cleanupWorktreeAndBranch(run, primary, worktree, branch);
    NodeFS.mkdirSync(worktreeRoot, { recursive: true });
    const addWt = await run({
      command: "git",
      args: ["-C", primary, "worktree", "add", "-B", branch, worktree, result.receipt.base],
      cwd: primary,
    });
    if (addWt.exitCode !== 0) {
      throw new Error(addWt.stderr.trim() || `git worktree add failed (${addWt.exitCode})`);
    }
    const patchFile = NodePath.join(
      resolveSafeTmpDir(),
      `sq-deps-apply-${process.pid}-${shortHash}.patch`,
    );
    NodeFS.writeFileSync(patchFile, result.patchBytes, { mode: 0o600 });
    try {
      const applyRes = await run({
        command: "git",
        args: ["-C", worktree, "apply", "--index", "--binary", patchFile],
        cwd: worktree,
      });
      if (applyRes.exitCode !== 0) {
        throw new Error(applyRes.stderr.trim() || `git apply failed (${applyRes.exitCode})`);
      }
    } finally {
      NodeFS.rmSync(patchFile, { force: true });
    }
    const appliedPaths = await readAppliedWorktreePaths(run, worktree);
    if (appliedPaths.length === 0) {
      await cleanupWorktreeAndBranch(run, primary, worktree, branch);
      state.repos[repoKey] = { ...prev, lastRunAt: now, lastStatus: "clean" };
      writeAutoDepsState(options.queueRoot, state);
      return { repo: repoKey, status: "clean" };
    }
    verifyAppliedWorktreeMatchesReceipt(worktree, appliedPaths, result.receipt);

    const { title, body } = formatReceiptCommitMessage(result.receipt);
    const commitRes = await run({
      command: "git",
      args: ["-C", worktree, "commit", "-m", title],
      cwd: worktree,
      env: { ...cleanGitProcessEnv(), ALLOW_LARGE_COMMIT: "1" },
      replaceEnv: true,
      timeoutMs: 120_000,
    });
    if (commitRes.exitCode !== 0) {
      throw new Error(
        commitRes.stderr.trim() ||
          commitRes.stdout.trim() ||
          `git commit failed (${commitRes.exitCode})`,
      );
    }

    const shipDeps = options.shipDeps ?? { ...defaultDeps(options.queueRoot), run };
    const sub = await submitJob(shipDeps, {
      worktree,
      branch,
      title,
      body,
      identity: {},
      autoDeps: true,
    });
    if (!sub.ok) throw new Error(sub.reason);
    submittedJobId = sub.id;
    submittedPatchSha = result.receipt.patch;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await cleanupWorktreeAndBranch(run, primary, worktree, branch);
    const prevEntry = state.repos[repoKey];
    state.repos[repoKey] = {
      ...prevEntry,
      lastRunAt: now,
      lastStatus: "error",
      ...(prevEntry?.failedDiffSha && prevEntry.failedReason === undefined && prevEntry.lastError
        ? { failedReason: prevEntry.lastError }
        : {}),
      lastError: message.slice(0, 400),
    };
    writeAutoDepsState(options.queueRoot, state);
    return { repo: repoKey, status: "error", error: message };
  }

  state.repos[repoKey] = {
    ...state.repos[repoKey],
    lastRunAt: now,
    lastStatus: "submitted",
    lastJobId: submittedJobId,
    lastDiffSha: submittedPatchSha,
    lastError: undefined,
  };
  try {
    writeAutoDepsState(options.queueRoot, state);
  } catch {
    // Job is already queued; state write failure must not remove its worktree.
  }

  try {
    (options.launchWorker ?? defaultLaunchAutoDepsWorker)(options.queueRoot, submittedJobId);
  } catch {
    // Job is already queued and recorded; the daemon or next worker pass will advance it.
  }
  return { repo: repoKey, status: "submitted", jobId: submittedJobId };
}

export async function runRepoDepAutoUpdate(
  options: DepsAutoUpdateOptions,
  rawRepo: string,
): Promise<RepoAutoDepOutcome> {
  const repoKey = normalizeDepRepoKey(rawRepo);
  const locked = await withAutoDepsLock(options.queueRoot, () =>
    runRepoDepAutoUpdateUnlocked(options, repoKey),
  );
  if (!locked.acquired) return { repo: repoKey, status: "skipped" };
  return locked.value;
}

export async function runDueDepAutoUpdates(options: DepsAutoUpdateOptions): Promise<{
  readonly skippedInFlight?: boolean | undefined;
  readonly outcomes: ReadonlyArray<RepoAutoDepOutcome>;
}> {
  const locked = await withAutoDepsLock(options.queueRoot, async () => {
    const now = nowSec(options.nowEpochSec);
    const run = options.run ?? nodeProcessRunner;
    const state = await reconcileEndedAutoDepJobs(options.queueRoot, now, run);
    const maxActive = Math.max(1, options.maxActiveAutoUpdates ?? 1);
    const { reposWithOpenJob, activeAutoJobs } = openShipJobsByRepo(options.queueRoot);
    if (activeAutoJobs >= maxActive) return [];

    const due = discoverRegisteredRepos(options.queueRoot)
      .map((entry) => ({
        repoKey: normalizeDepRepoKey(entry.repo),
        lastRunAt: state.repos[normalizeDepRepoKey(entry.repo)]?.lastRunAt ?? 0,
      }))
      .filter(
        (item) =>
          !reposWithOpenJob.has(item.repoKey) && now - item.lastRunAt >= DEP_CHECK_INTERVAL_S,
      )
      .toSorted((a, b) => a.lastRunAt - b.lastRunAt || a.repoKey.localeCompare(b.repoKey));

    const next = due[0];
    if (!next) return [];
    return [await runRepoDepAutoUpdateUnlocked(options, next.repoKey)];
  });
  if (!locked.acquired) return { skippedInFlight: true, outcomes: [] };
  return { outcomes: locked.value };
}
