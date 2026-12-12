// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Single-pass non-blocking Renovate auto-updater: runs once per repo on cadence, submits mature >=7-day updates, backs off silently on failure.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { defaultDeps } from "./cli.ts";
import { normalizeDepRepoKey, resolveSafeTmpDir } from "./depsEcosystems.ts";
import type { ExportPatchReceipt } from "./depsExportPatch.ts";
import { runSinglePassRenovate, type SinglePassRenovateResult } from "./depsRenovateRunner.ts";
import {
  cleanupWorktreeAndBranch,
  parseGitHubSlug,
  readRepoDependencyFilesAtRef,
  resolveBaseBranchAndWorktreeRoot,
  resolveRegisteredRepoPrimary,
} from "./depsRepoFiles.ts";
import { worktreeChanges } from "./gitQueries.ts";
import { isEnded, listJobIds, readJob } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { isProcessAlive } from "./processIdentity.ts";
import { discoverRegisteredRepos } from "./repoRequirements.ts";
import { submitJob } from "./submit.ts";
import type { ProcessRunner, ShipQueueDeps } from "./types.ts";
import { launchDetachedWorker, withoutAppImageRuntime } from "./workerLauncher.ts";
import { readCurrentWorkerVersion } from "./workerVersion.ts";

const DEP_CHECK_INTERVAL_S = 20 * 3600;
const DEP_FAILED_BACKOFF_S = 7 * 24 * 3600;
const AUTO_STATE_FILENAME = "auto-state.json";

export type RepoAutoDepStatus = "clean" | "submitted" | "skipped_backoff" | "failed" | "error";

export interface RepoAutoDepState {
  readonly lastRunAt: number;
  readonly lastStatus: RepoAutoDepStatus;
  readonly lastJobId?: string | undefined;
  readonly lastDiffSha?: string | undefined;
  readonly failedDiffSha?: string | undefined;
  readonly failedAt?: number | undefined;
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

function cleanProcessEnv(): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(withoutAppImageRuntime(process.env))) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function resolveNodeBinary(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const cleanEnv = withoutAppImageRuntime(env);
  if (
    process.execPath &&
    !process.execPath.startsWith("/tmp/.mount_") &&
    /(?:^|[/\\])node(?:\.exe)?$/i.test(process.execPath)
  ) {
    return process.execPath;
  }
  const ciNode = NodePath.join(
    NodeOS.homedir(),
    ".local",
    "share",
    "ship-queue-ci",
    "node",
    "bin",
    "node",
  );
  if (NodeFS.existsSync(ciNode)) return ciNode;
  for (const dir of (cleanEnv.PATH ?? "").split(NodePath.delimiter)) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, "node");
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      // next
    }
  }
  return undefined;
}

function resolveCliEntry(queueRoot: string): string {
  const staged = readCurrentWorkerVersion(queueRoot)?.entryPath;
  if (staged && NodeFS.existsSync(staged)) return staged;
  const installed = NodePath.join(
    NodeOS.homedir(),
    ".local",
    "lib",
    "marscode-tools",
    "ship-queue",
    "dist",
    "bin.mjs",
  );
  if (NodeFS.existsSync(installed)) return installed;
  const fallback = NodeURL.fileURLToPath(new URL("./cli.ts", import.meta.url));
  if (fallback.startsWith("/tmp/.mount_")) {
    throw new Error("cannot locate ship-queue worker entrypoint outside AppImage mount");
  }
  return fallback;
}

function defaultLaunchWorker(queueRoot: string, jobId: string): void {
  const nodePath = resolveNodeBinary(process.env);
  launchDetachedWorker({
    root: queueRoot,
    cliPath: resolveCliEntry(queueRoot),
    env: process.env,
    isAlive: isProcessAlive,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone ship-queue runtime has no Effect runtime.
    platform: NodeOS.platform(),
    ...(nodePath ? { nodePath } : {}),
    jobId,
  });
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
      state.repos[repoKey] = {
        lastRunAt: entry.lastRunAt,
        lastStatus: "failed",
        lastJobId: entry.lastJobId,
        lastDiffSha: entry.lastDiffSha,
        failedDiffSha: entry.lastDiffSha,
        failedAt: now,
        lastError: job?.reason ?? "job record missing",
      };
    }
  }
  if (changed) writeAutoDepsState(queueRoot, state);
  return state;
}

function formatCommitTitle(receipt: ExportPatchReceipt): string {
  const count = receipt.updates.length;
  const first = receipt.updates[0]?.depName;
  return count === 1 && first
    ? `chore(deps): update ${first}`
    : `chore(deps): update ${count} dependencies`;
}

function formatCommitBody(receipt: ExportPatchReceipt): string {
  const lines = receipt.updates.slice(0, 40).map((u) => {
    const from = u.currentValue ?? "";
    const to = u.newVersion ?? u.newValue ?? "";
    return `- \`${u.depName ?? "unknown"}\` (${u.packageFile ?? ""}): \`${from}\` -> \`${to}\``;
  });
  if (receipt.updates.length > 40) {
    lines.push(`- ...and ${receipt.updates.length - 40} more updates`);
  }
  return `Automated dependency update prepared by Renovate.\n\n${lines.join("\n")}\n`;
}

export async function runRepoDepAutoUpdate(
  options: DepsAutoUpdateOptions,
  rawRepo: string,
): Promise<RepoAutoDepOutcome> {
  const repoKey = normalizeDepRepoKey(rawRepo);
  const now = nowSec(options.nowEpochSec);
  const run = options.run ?? nodeProcessRunner;
  const state = await reconcileEndedAutoDepJobs(options.queueRoot, now, run);
  const primary = resolveRegisteredRepoPrimary(options.queueRoot, repoKey);
  if (!primary) {
    return { repo: repoKey, status: "error", error: `repository '${repoKey}' is not registered` };
  }

  let worktree: string | undefined;
  let branch: string | undefined;
  try {
    const remote = await run({
      command: "git",
      args: ["-C", primary, "remote", "get-url", "origin"],
      cwd: primary,
    });
    const repoSlug = remote.exitCode === 0 ? parseGitHubSlug(remote.stdout) : null;
    if (!repoSlug) throw new Error(`repository '${repoKey}' has no GitHub origin remote`);
    const { baseBranch, worktreeRoot } = await resolveBaseBranchAndWorktreeRoot(run, primary);
    await run({
      command: "git",
      args: ["-C", primary, "fetch", "origin", baseBranch],
      cwd: primary,
      timeoutMs: 60_000,
    });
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
        })
      : await runSinglePassRenovate({
          queueRoot: options.queueRoot,
          repoKey,
          repoSlug,
          baseBranch,
          paths: tracked.paths,
          pinsText: tracked.pinsText,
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

    const prev = state.repos[repoKey];
    if (
      prev?.failedDiffSha === result.receipt.patch &&
      prev.failedAt !== undefined &&
      prev.failedAt > now - DEP_FAILED_BACKOFF_S
    ) {
      state.repos[repoKey] = { ...prev, lastRunAt: now, lastStatus: "skipped_backoff" };
      writeAutoDepsState(options.queueRoot, state);
      return { repo: repoKey, status: "skipped_backoff" };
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
    const dirty = await worktreeChanges(run, worktree);
    if (dirty.length === 0) {
      await cleanupWorktreeAndBranch(run, primary, worktree, branch);
      state.repos[repoKey] = { ...prev, lastRunAt: now, lastStatus: "clean" };
      writeAutoDepsState(options.queueRoot, state);
      return { repo: repoKey, status: "clean" };
    }

    const title = formatCommitTitle(result.receipt);
    const body = formatCommitBody(result.receipt);
    const commitRes = await run({
      command: "git",
      args: ["-C", worktree, "commit", "-m", title],
      cwd: worktree,
      env: cleanProcessEnv(),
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

    state.repos[repoKey] = {
      ...prev,
      lastRunAt: now,
      lastStatus: "submitted",
      lastJobId: sub.id,
      lastDiffSha: result.receipt.patch,
      lastError: undefined,
    };
    writeAutoDepsState(options.queueRoot, state);
    (options.launchWorker ?? defaultLaunchWorker)(options.queueRoot, sub.id);
    return { repo: repoKey, status: "submitted", jobId: sub.id };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await cleanupWorktreeAndBranch(run, primary, worktree, branch);
    state.repos[repoKey] = {
      ...state.repos[repoKey],
      lastRunAt: now,
      lastStatus: "error",
      lastError: message.slice(0, 400),
    };
    writeAutoDepsState(options.queueRoot, state);
    return { repo: repoKey, status: "error", error: message };
  }
}

export async function runDueDepAutoUpdates(options: DepsAutoUpdateOptions): Promise<{
  readonly skippedInFlight?: boolean | undefined;
  readonly outcomes: ReadonlyArray<RepoAutoDepOutcome>;
}> {
  const rootKey = NodePath.resolve(options.queueRoot);
  if (inFlightRoots.has(rootKey)) return { skippedInFlight: true, outcomes: [] };
  inFlightRoots.add(rootKey);
  try {
    const now = nowSec(options.nowEpochSec);
    const run = options.run ?? nodeProcessRunner;
    const state = await reconcileEndedAutoDepJobs(options.queueRoot, now, run);
    const maxActive = Math.max(1, options.maxActiveAutoUpdates ?? 1);
    const { reposWithOpenJob, activeAutoJobs } = openShipJobsByRepo(options.queueRoot);
    if (activeAutoJobs >= maxActive) return { outcomes: [] };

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
    if (!next) return { outcomes: [] };
    const outcome = await runRepoDepAutoUpdate(options, next.repoKey);
    return { outcomes: [outcome] };
  } finally {
    inFlightRoots.delete(rootKey);
  }
}
