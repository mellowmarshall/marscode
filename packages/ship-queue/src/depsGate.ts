// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodePath from "node:path";

import { normalizeDepRepoKey } from "./depsEcosystems.ts";
import { type DepsExceptionOptions, isDepsExemptRepo } from "./depsExceptions.ts";
import { readRepoDependencyFilesAtRef } from "./depsRepoFiles.ts";
import { type DepsScanOptions, evaluateDepsGate, scanShipQueueDepsRepo } from "./depsScan.ts";
import { SqliteDepsStore } from "./depsStore.ts";
import { DEP_DAY_S, depFilesEqual } from "./depsTypes.ts";
import { appendLog, mark, updateJob } from "./jobStore.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

function clockEpochSec(deps: ShipQueueDeps): number {
  const ms = Date.parse(deps.clock.now());
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : Math.floor(Date.now() / 1000);
}

export async function checkJobDepsGate(
  deps: ShipQueueDeps,
  job: JobRecord,
  commitRef: string,
  exceptionOptions?: DepsExceptionOptions,
  scanOptions?: Pick<DepsScanOptions, "runRepoScan" | "lookup">,
): Promise<"go" | "blocked"> {
  const repoKey = normalizeDepRepoKey(job.repo);
  if (isDepsExemptRepo(repoKey, exceptionOptions)) {
    if (job.waiting_for === "dependencies") {
      mark(deps.root, job.id, `DEPENDENCIES_CLEARED job=${job.id} repo=${repoKey} reason=exempt`);
      updateJob(deps.root, job.id, { state: "running", waiting_for: undefined });
    }
    return "go";
  }
  const now = clockEpochSec(deps);
  const store = new SqliteDepsStore(deps.root);
  let holding = false;
  try {
    store.importLegacyJsonIfNeeded(now);
    holding = Boolean(store.getRepoState(repoKey)?.holding);
  } finally {
    store.close();
  }
  if (!holding) {
    if (job.waiting_for === "dependencies") {
      updateJob(deps.root, job.id, { state: "running", waiting_for: undefined });
    }
    return "go";
  }

  let files: Readonly<Record<string, string>> = {};
  try {
    const read = await readRepoDependencyFilesAtRef({
      repoDir: job.worktree,
      ref: commitRef,
      run: deps.run,
    });
    files = read.files;
  } catch (err) {
    appendLog(
      deps.root,
      job.id,
      `dependency gate could not read dependency files at ${commitRef}: ${err instanceof Error ? err.message : String(err)}`,
    );
    if (job.waiting_for !== "dependencies") {
      mark(deps.root, job.id, `DEPENDENCIES_HOLD job=${job.id} repo=${repoKey} reason=read_failed`);
      updateJob(deps.root, job.id, { state: "waiting", waiting_for: "dependencies" });
    }
    return "blocked";
  }

  let gate = evaluateDepsGate({
    queueRoot: deps.root,
    repo: repoKey,
    jobId: job.id,
    worktree: job.worktree,
    files,
    nowEpochSec: () => now,
    exceptionOptions,
  });

  if (!gate.allowed && gate.reason === "checkout_scan_required") {
    appendLog(
      deps.root,
      job.id,
      `dependency gate scanning checkout (${repoKey}) because branch dependency files differ from main`,
    );
    await scanShipQueueDepsRepo(
      {
        queueRoot: deps.root,
        run: deps.run,
        nowEpochSec: () => now,
        exceptionOptions,
        ...scanOptions,
      },
      { repo: repoKey, checkout: job.worktree, checkoutRef: commitRef },
    );
    gate = evaluateDepsGate({
      queueRoot: deps.root,
      repo: repoKey,
      jobId: job.id,
      worktree: job.worktree,
      files,
      nowEpochSec: () => now,
      exceptionOptions,
    });
  }

  if (!gate.allowed) {
    if (job.waiting_for !== "dependencies") {
      mark(
        deps.root,
        job.id,
        `DEPENDENCIES_HOLD job=${job.id} repo=${repoKey} reason=${gate.reason}`,
      );
      appendLog(
        deps.root,
        job.id,
        `job held by dependency gate (${gate.reason}); approve or reject in MarsCode or run: ship-queue deps status ${repoKey}`,
      );
      updateJob(deps.root, job.id, { state: "waiting", waiting_for: "dependencies" });
    }
    return "blocked";
  }

  if (job.waiting_for === "dependencies") {
    mark(
      deps.root,
      job.id,
      `DEPENDENCIES_CLEARED job=${job.id} repo=${repoKey} reason=${gate.reason}`,
    );
    updateJob(deps.root, job.id, { state: "running", waiting_for: undefined });
  }
  return "go";
}

export async function bindSubmittedDepAttempt(input: {
  readonly queueRoot: string;
  readonly jobId: string;
  readonly repo: string;
  readonly worktree: string;
  readonly headSha: string;
  readonly run: ShipQueueDeps["run"];
  readonly nowEpochSec?: (() => number) | undefined;
}): Promise<void> {
  const repoKey = normalizeDepRepoKey(input.repo);
  const now = input.nowEpochSec ? input.nowEpochSec() : Math.floor(Date.now() / 1000);
  const store = new SqliteDepsStore(input.queueRoot);
  let candidate = false;
  try {
    const state = store.getRepoState(repoKey);
    const attempt = state?.attempt;
    if (
      attempt &&
      (attempt.status === "ready" || attempt.status === "failed") &&
      attempt.worktree &&
      NodePath.resolve(attempt.worktree) === NodePath.resolve(input.worktree)
    ) {
      candidate = true;
    }
  } finally {
    store.close();
  }
  if (!candidate) return;

  const { files } = await readRepoDependencyFilesAtRef({
    repoDir: input.worktree,
    ref: input.headSha,
    run: input.run,
  });

  const commitStore = new SqliteDepsStore(input.queueRoot);
  try {
    commitStore.runInImmediateTransaction(() => {
      const state = commitStore.getRepoState(repoKey);
      const attempt = state?.attempt;
      if (
        !state ||
        !attempt ||
        (attempt.status !== "ready" && attempt.status !== "failed") ||
        !attempt.worktree ||
        NodePath.resolve(attempt.worktree) !== NodePath.resolve(input.worktree)
      ) {
        return;
      }
      if (!depFilesEqual(files, attempt.expected)) {
        throw new Error("update job dependencies differ from the prepared update");
      }
      commitStore.saveRepoState(
        {
          ...state,
          attempt: {
            ...attempt,
            job: input.jobId,
            status: "ready",
          },
        },
        now,
      );
    });
  } finally {
    commitStore.close();
  }
}

export function recordDepAttemptOutcome(input: {
  readonly queueRoot: string;
  readonly repo: string;
  readonly jobId: string;
  readonly outcome: "merged" | "failed";
  readonly error?: string | undefined;
  readonly nowEpochSec?: (() => number) | undefined;
}): void {
  const repoKey = normalizeDepRepoKey(input.repo);
  const now = input.nowEpochSec ? input.nowEpochSec() : Math.floor(Date.now() / 1000);
  const store = new SqliteDepsStore(input.queueRoot);
  try {
    const existing = store.getRepoState(repoKey);
    if (existing?.attempt?.job !== input.jobId) return;
    store.runInImmediateTransaction(() => {
      const state = store.getRepoState(repoKey);
      const attempt = state?.attempt;
      if (!state || !attempt || attempt.job !== input.jobId) return;
      if (input.outcome === "merged") {
        store.saveRepoState(
          {
            ...state,
            attempt: { ...attempt, status: "merged" },
            decision: {
              kind: "updated",
              until: now + DEP_DAY_S,
              files: attempt.expected ?? attempt.report.files ?? {},
              report: attempt.report.id,
            },
          },
          now,
        );
      } else {
        store.saveRepoState(
          {
            ...state,
            attempt: {
              ...attempt,
              status: "failed",
              ...(input.error ? { error: input.error } : {}),
            },
          },
          now,
        );
      }
    });
  } finally {
    store.close();
  }
}
