// oxlint-disable effecttsgo/node-builtin-import -- Post-merge sync hook execution (`ship_post_merge` + `SYNC_EXIT=`), idempotent across crash recovery.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ciLiveLogPath, clearCiLiveLog } from "./ciLiveLog.ts";
import { parseShipDeclaration } from "./declaration.ts";
import { readShipConfAtCommit } from "./declarationFile.ts";
import { extractBaseStepTree } from "./declarationValidation.ts";
import { declaredDeployTargets, hasAnyDeployTarget } from "./deployState.ts";
import { currentBranch, git, gitOut, revParse, trackedWorktreeChanges } from "./gitQueries.ts";
import { appendLog, jobDir, listJobIds, mark, readJob, readLog, updateJob } from "./jobStore.ts";
import { hasPostMergeDeployOutcome, runPostMergeDeploy } from "./postMergeDeploy.ts";
import { parseSafeStepCommand, runLocalStep } from "./stepRunner.ts";
import type { JobRecord, ProcessRunner, ShipQueueDeps } from "./types.ts";

const FETCH_ATTEMPTS = 3;
const DEFAULT_POST_MERGE_TIMEOUT_MS = 15 * 60_000;
const SYNC_EXIT_RE = /^SYNC_EXIT=(-?\d+)\s*$/m;
const SYNC_STEP_NAME = "ship_post_merge";

function countJobsBehind(root: string, currentJob: JobRecord): number {
  let count = 0;
  for (const id of listJobIds(root, { open: true })) {
    if (id === currentJob.id) continue;
    const other = readJob(root, id);
    if (!other || other.repo !== currentJob.repo) continue;
    if (other.state !== "queued" && other.state !== "running") {
      continue;
    }
    count += 1;
  }
  return count;
}

/** The sync as a step, like `ship_merge`; a sync run again after a crash replaces its earlier entry. */
function recordSyncStep(root: string, jobId: string, exitCode: number, ms: number): void {
  const earlier = (readJob(root, jobId)?.steps ?? []).filter((s) => s.name !== SYNC_STEP_NAME);
  updateJob(root, jobId, {
    steps: [...earlier, { name: SYNC_STEP_NAME, host: "local", exit: exitCode, ms }],
  });
  mark(root, jobId, `STEP name=${SYNC_STEP_NAME} host=local exit=${exitCode} ms=${ms}`);
}

function recordSyncExit(root: string, jobId: string, exitCode: number): void {
  updateJob(root, jobId, { sync_exit: exitCode });
  mark(root, jobId, `SYNC_EXIT=${exitCode}`);
}

async function fetchRemoteQuiet(
  run: ProcessRunner,
  cwd: string,
  remote: string,
): Promise<{ readonly ok: boolean; readonly error: string }> {
  let lastError = "";
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt += 1) {
    const res = await git(run, cwd, ["fetch", "-q", remote]);
    if (res.exitCode === 0) return { ok: true, error: "" };
    lastError = `${res.stderr}${res.stdout}`.trim() || `exit ${res.exitCode}`;
  }
  return { ok: false, error: lastError };
}

async function fastForwardPrimaryBase(
  deps: ShipQueueDeps,
  job: JobRecord,
): Promise<{
  readonly baseRef: string;
  readonly baseSha: string;
  readonly fetchFailed: boolean;
} | null> {
  const fetchRes = await fetchRemoteQuiet(deps.run, job.primary, job.remote);
  if (!fetchRes.ok) {
    appendLog(
      deps.root,
      job.id,
      `post-merge fetch ${job.remote} failed after ${FETCH_ATTEMPTS} attempts: ${fetchRes.error}`,
    );
  }
  const baseRef = `${job.remote}/${job.base_branch}`;
  const baseSha =
    (await revParse(deps.run, job.primary, `refs/remotes/${baseRef}`)) ??
    (await revParse(deps.run, job.primary, job.base_branch));
  if (!baseSha) return null;

  if (fetchRes.ok) {
    const branch = await currentBranch(deps.run, job.primary);
    if (branch !== job.base_branch) {
      appendLog(
        deps.root,
        job.id,
        `primary checkout ${job.primary} not fast-forwarded: on ${branch ?? "detached HEAD"} (expected ${job.base_branch})`,
      );
    } else {
      const trackedChanges = await trackedWorktreeChanges(deps.run, job.primary);
      if (trackedChanges.length > 0) {
        appendLog(
          deps.root,
          job.id,
          `primary checkout ${job.primary} not fast-forwarded: tracked changes present (${trackedChanges.length})`,
        );
      } else {
        const ff = await git(deps.run, job.primary, ["merge", "--ff-only", "-q", baseSha]);
        if (ff.exitCode !== 0) {
          const detail = ff.stderr.trim() || `git merge --ff-only exited ${ff.exitCode}`;
          appendLog(
            deps.root,
            job.id,
            `primary checkout ${job.primary} not fast-forwarded: ${detail}`,
          );
        }
      }
    }
  }
  return { baseRef, baseSha, fetchFailed: !fetchRes.ok };
}

/**
 * Executes a repository's declared `ship_post_merge` hook after merge cleanup.
 * Idempotent across crash-after-merge recovery: skips execution once `sync_exit` is recorded.
 * Non-zero exits are logged and marked via `SYNC_EXIT=<nonzero>` without marking the merged PR as unmerged.
 */
export async function runPostMergeSync(
  deps: ShipQueueDeps,
  job: JobRecord,
  pr: number,
  options?: { readonly onBeforeInteractiveDeploy?: (() => void) | undefined },
): Promise<void> {
  let recordedSyncExit: number | undefined =
    typeof job.sync_exit === "number" ? job.sync_exit : undefined;
  const existingLog = readLog(deps.root, job.id);
  if (recordedSyncExit === undefined) {
    const existingMatch = SYNC_EXIT_RE.exec(existingLog);
    if (existingMatch?.[1] !== undefined) {
      const parsedExit = Number.parseInt(existingMatch[1], 10);
      if (Number.isFinite(parsedExit)) {
        updateJob(deps.root, job.id, { sync_exit: parsedExit });
        recordedSyncExit = parsedExit;
      }
    }
  }
  if (recordedSyncExit !== undefined && hasPostMergeDeployOutcome(existingLog)) {
    if (job.waiting_for === "deploy") updateJob(deps.root, job.id, { waiting_for: undefined });
    return;
  }

  let stepTree: string | null = null;
  try {
    const base = await fastForwardPrimaryBase(deps, job);
    if (!base) return;

    const confRead = await readShipConfAtCommit(deps.run, job.primary, base.baseSha);
    if (!confRead || !confRead.text.trim()) return;
    const playbookText =
      (await gitOut(deps.run, job.primary, ["show", `${base.baseSha}:playbook.json`])) ?? "";
    const decl = parseShipDeclaration(confRead.text, playbookText, confRead.file);
    const cmdline = decl.postMerge.trim();
    const deployTargets = declaredDeployTargets(decl);
    const hasDeployTargets = hasAnyDeployTarget(deployTargets);
    if (recordedSyncExit !== undefined) {
      if (!base.fetchFailed && hasDeployTargets) {
        await runPostMergeDeploy({
          deps,
          job,
          pr,
          baseRef: base.baseRef,
          baseSha: base.baseSha,
          decl,
          postMergeRan: true,
          postMergeExit: recordedSyncExit,
          onBeforeInteractiveDeploy: options?.onBeforeInteractiveDeploy,
        });
      } else if (job.waiting_for === "deploy") {
        updateJob(deps.root, job.id, { waiting_for: undefined });
      }
      return;
    }
    if (!cmdline) {
      if (!base.fetchFailed && hasDeployTargets) {
        await runPostMergeDeploy({
          deps,
          job,
          pr,
          baseRef: base.baseRef,
          baseSha: base.baseSha,
          decl,
          postMergeRan: false,
          onBeforeInteractiveDeploy: options?.onBeforeInteractiveDeploy,
        });
      }
      return;
    }

    mark(deps.root, job.id, `POST_MERGE job=${job.id}`);

    if (base.fetchFailed) {
      appendLog(
        deps.root,
        job.id,
        `post-merge sync aborted: remote fetch failed; refusing to sync stale ${base.baseRef} (PR #${pr} remains merged)`,
      );
      recordSyncExit(deps.root, job.id, 1);
      return;
    }

    const safeCmd = parseSafeStepCommand(cmdline);
    if (!safeCmd.ok) {
      appendLog(
        deps.root,
        job.id,
        `post-merge refused: ${safeCmd.error} (PR #${pr} remains merged)`,
      );
      recordSyncExit(deps.root, job.id, 1);
      return;
    }

    stepTree = NodePath.join(jobDir(deps.root, job.id), "work", "post-merge-tree");
    const postMergeOnlyDecl = {
      ...parseShipDeclaration(""),
      postMerge: cmdline,
      stepTree: decl.stepTree,
    };
    const extracted = await extractBaseStepTree({
      run: deps.run,
      primary: job.primary,
      baseSha: base.baseSha,
      decl: postMergeOnlyDecl,
      destDir: stepTree,
    });
    if (!extracted.ok) {
      appendLog(
        deps.root,
        job.id,
        `post-merge extract failed: ${extracted.error ?? "unknown error"} (PR #${pr} remains merged)`,
      );
      recordSyncExit(deps.root, job.id, 1);
      return;
    }

    const started = performance.now();
    const res = await runLocalStep({
      mode: "post-merge",
      ctx: {
        jobId: job.id,
        repo: job.repo,
        primary: job.primary,
        worktree: job.worktree,
        branch: job.branch,
        baseRef: base.baseRef,
        baseSha: base.baseSha,
        ontoSha: job.rebased_onto,
        tipSha: job.pushed_sha ?? job.head_sha,
        ghRepo: decl.ghRepo || job.repo,
        queueRoot: deps.root,
        stepTree,
        dataRoot: process.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "",
        pr,
        worktreeRoot: decl.worktreeRoot || undefined,
        jobsBehind: countJobsBehind(deps.root, job),
      },
      cmdline,
      cwd: job.primary,
      // The base's sync fetches the merged base from the forge.
      forge: true,
      timeoutMs: deps.postMergeTimeoutMs ?? DEFAULT_POST_MERGE_TIMEOUT_MS,
      supervise: {
        liveLogPath: ciLiveLogPath(deps.root, job.id),
        jobId: job.id,
        label: "post-merge sync",
        log: (text) => appendLog(deps.root, job.id, text),
      },
      run: deps.run,
    });

    const ms = Math.round(performance.now() - started);
    const combined = `${res.stdout}${res.stderr}`.trim();
    if (combined) appendLog(deps.root, job.id, combined);
    if (res.exitCode !== 0) {
      appendLog(
        deps.root,
        job.id,
        `post-merge sync exited ${res.exitCode} (PR #${pr} remains merged)`,
      );
    }
    recordSyncStep(deps.root, job.id, res.exitCode, ms);
    recordSyncExit(deps.root, job.id, res.exitCode);
    if (hasDeployTargets) {
      await runPostMergeDeploy({
        deps,
        job,
        pr,
        baseRef: base.baseRef,
        baseSha: base.baseSha,
        decl,
        postMergeRan: true,
        postMergeExit: res.exitCode,
        onBeforeInteractiveDeploy: options?.onBeforeInteractiveDeploy,
      });
    }
  } catch (err) {
    appendLog(
      deps.root,
      job.id,
      `post-merge sync error: ${err instanceof Error ? err.message : String(err)} (PR #${pr} remains merged)`,
    );
    recordSyncExit(deps.root, job.id, 1);
  } finally {
    clearCiLiveLog(deps.root, job.id);
    if (stepTree) {
      NodeFS.rmSync(stepTree, { recursive: true, force: true });
    }
  }
}
