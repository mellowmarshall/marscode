// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Commits prepared dependency worktrees, opens tracking issues, and submits to ship-queue.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { defaultDeps } from "./cli.ts";
import { resolveRegisteredRepoPrimary } from "./depsRepoFiles.ts";
import { SqliteDepsStore } from "./depsStore.ts";
import type { DepReportRecord, DepRepoState } from "./depsTypes.ts";
import { resolveRepoSlug, worktreeChanges } from "./gitQueries.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { isProcessAlive } from "./processIdentity.ts";
import { submitJob } from "./submit.ts";
import type { ProcessRunner, ShipQueueDeps } from "./types.ts";
import { launchDetachedWorker, withoutAppImageRuntime } from "./workerLauncher.ts";
import { readCurrentWorkerVersion } from "./workerVersion.ts";

export interface DepsAutoSubmitOptions {
  readonly queueRoot: string;
  readonly nowEpochSec?: (() => number) | undefined;
  readonly run?: ProcessRunner | undefined;
  readonly shipDeps?: ShipQueueDeps | undefined;
  readonly createIssue?:
    | ((input: {
        readonly repoSlug: string;
        readonly title: string;
        readonly body: string;
        readonly cwd: string;
      }) => Promise<number>)
    | undefined;
  readonly closeIssue?:
    | ((input: {
        readonly repoSlug: string;
        readonly issueNumber: number;
        readonly comment: string;
        readonly cwd: string;
      }) => Promise<void>)
    | undefined;
  readonly launchWorker?: ((queueRoot: string, jobId: string) => void) | undefined;
  readonly isPidAlive?: ((pid: number) => boolean) | undefined;
}

export interface SubmittedDepAttempt {
  readonly repo: string;
  readonly attemptId: string;
  readonly jobId: string;
  readonly issueNumber: number;
}

const ISSUE_URL_NUMBER_RE = /\/issues\/([0-9]+)\b/;
const DEP_SUBMIT_INFLIGHT_S = 900;

function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function cleanProcessEnv(): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(withoutAppImageRuntime(process.env))) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function nowSec(fn?: () => number): number {
  return fn ? fn() : Math.floor(Date.now() / 1000);
}

function formatUpdateTitle(report: DepReportRecord): string {
  const count = report.updates.length;
  return count === 1
    ? `chore(deps): update ${report.updates[0]!.depName}`
    : `chore(deps): update ${count} dependencies`;
}

function formatUpdateSummary(report: DepReportRecord): string {
  const lines = report.updates
    .slice(0, 40)
    .map(
      (u) => `- \`${u.depName}\` (${u.packageFile}): \`${u.currentValue}\` -> \`${u.newValue}\``,
    );
  if (report.updates.length > 40) {
    lines.push(`- ...and ${report.updates.length - 40} more updates`);
  }
  return lines.join("\n");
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

async function defaultCreateIssue(
  run: ProcessRunner,
  input: {
    readonly repoSlug: string;
    readonly title: string;
    readonly body: string;
    readonly cwd: string;
  },
): Promise<number> {
  const res = await run({
    command: "gh",
    args: ["issue", "create", "-R", input.repoSlug, "--title", input.title, "--body", input.body],
    cwd: input.cwd,
    env: cleanProcessEnv(),
    replaceEnv: true,
    timeoutMs: 30_000,
  });
  if (res.exitCode !== 0) {
    throw new Error(
      res.stderr.trim() || res.stdout.trim() || `gh issue create failed (${res.exitCode})`,
    );
  }
  const match = ISSUE_URL_NUMBER_RE.exec(res.stdout.trim());
  const num = match?.[1] ? Number.parseInt(match[1], 10) : Number.NaN;
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`could not parse issue number from gh output: ${res.stdout.trim()}`);
  }
  return num;
}

async function defaultCloseIssue(
  run: ProcessRunner,
  input: {
    readonly repoSlug: string;
    readonly issueNumber: number;
    readonly comment: string;
    readonly cwd: string;
  },
): Promise<void> {
  await run({
    command: "gh",
    args: [
      "issue",
      "close",
      String(input.issueNumber),
      "-R",
      input.repoSlug,
      "--comment",
      input.comment,
    ],
    cwd: input.cwd,
    env: cleanProcessEnv(),
    replaceEnv: true,
    timeoutMs: 30_000,
  }).catch(() => undefined);
}

async function cleanupAttemptWorktree(
  run: ProcessRunner,
  primary: string | null,
  worktree: string | undefined,
  branch: string | undefined,
): Promise<void> {
  if (primary && worktree) {
    await run({
      command: "git",
      args: ["-C", primary, "worktree", "remove", "--force", worktree],
      cwd: primary,
    }).catch(() => undefined);
  }
  if (worktree && NodeFS.existsSync(worktree)) {
    NodeFS.rmSync(worktree, { recursive: true, force: true });
  }
  if (primary && branch) {
    await run({
      command: "git",
      args: ["-C", primary, "branch", "-D", branch],
      cwd: primary,
    }).catch(() => undefined);
  }
}

function markAttemptFailed(
  queueRoot: string,
  repo: string,
  attemptId: string,
  message: string,
  now: number,
): void {
  const store = new SqliteDepsStore(queueRoot);
  try {
    store.runInImmediateTransaction(() => {
      const latest = store.getRepoState(repo);
      if (!latest?.attempt || latest.attempt.id !== attemptId) return;
      store.saveRepoState(
        {
          ...latest,
          attempt: {
            ...latest.attempt,
            status: "failed",
            error: message,
          },
        },
        now,
      );
    });
  } finally {
    store.close();
  }
}

function claimReadyAttempt(
  queueRoot: string,
  repo: string,
  attemptId: string,
  now: number,
  isAlive: (pid: number) => boolean,
): DepRepoState | null {
  const store = new SqliteDepsStore(queueRoot);
  try {
    return store.runInImmediateTransaction(() => {
      const latest = store.getRepoState(repo);
      const attempt = latest?.attempt;
      if (
        !latest ||
        !attempt ||
        attempt.id !== attemptId ||
        attempt.status !== "ready" ||
        attempt.job ||
        !attempt.worktree ||
        !attempt.branch
      ) {
        return null;
      }
      const claimFresh =
        attempt.claimedAt !== undefined && attempt.claimedAt > now - DEP_SUBMIT_INFLIGHT_S;
      if (claimFresh && attempt.claimPid !== undefined && isAlive(attempt.claimPid)) {
        return null;
      }
      const claimed: DepRepoState = {
        ...latest,
        attempt: {
          ...attempt,
          claimPid: process.pid,
          claimedAt: now,
        },
      };
      store.saveRepoState(claimed, now);
      return claimed;
    });
  } finally {
    store.close();
  }
}

export async function submitReadyDepAttempts(options: DepsAutoSubmitOptions): Promise<{
  readonly submitted: ReadonlyArray<SubmittedDepAttempt>;
  readonly failed: ReadonlyArray<{ readonly repo: string; readonly error: string }>;
}> {
  const now = nowSec(options.nowEpochSec);
  const run = options.run ?? nodeProcessRunner;
  const isAlive = options.isPidAlive ?? defaultPidAlive;
  const shipDeps = options.shipDeps ?? { ...defaultDeps(options.queueRoot), run };
  const createIssue = options.createIssue ?? ((input) => defaultCreateIssue(run, input));
  const closeIssue = options.closeIssue ?? ((input) => defaultCloseIssue(run, input));
  const launchWorker = options.launchWorker ?? defaultLaunchWorker;
  const cleanEnv = cleanProcessEnv();

  const store = new SqliteDepsStore(options.queueRoot);
  let candidates: Array<{ readonly repo: string; readonly attemptId: string }> = [];
  try {
    candidates = store
      .listRepoStates(now)
      .filter(
        (s) =>
          s.attempt?.status === "ready" &&
          !s.attempt.job &&
          Boolean(s.attempt.worktree) &&
          Boolean(s.attempt.branch),
      )
      .map((s) => ({ repo: s.repo, attemptId: s.attempt!.id }));
  } finally {
    store.close();
  }

  const submitted: SubmittedDepAttempt[] = [];
  const failed: Array<{ readonly repo: string; readonly error: string }> = [];

  for (const candidate of candidates) {
    const claimed = claimReadyAttempt(
      options.queueRoot,
      candidate.repo,
      candidate.attemptId,
      nowSec(options.nowEpochSec),
      isAlive,
    );
    const attempt = claimed?.attempt;
    if (!claimed || !attempt || !attempt.worktree || !attempt.branch) continue;
    const primary = resolveRegisteredRepoPrimary(options.queueRoot, claimed.repo);
    let createdIssueNumber: number | null = null;
    let resolvedSlug: string | null = null;
    let submittedJobId: string | null = null;
    try {
      if (!NodeFS.existsSync(attempt.worktree)) {
        throw new Error("prepared dependency worktree is missing");
      }
      const title = formatUpdateTitle(attempt.report);
      const dirty = await worktreeChanges(run, attempt.worktree);
      if (dirty.length > 0) {
        const addRes = await run({
          command: "git",
          args: ["-C", attempt.worktree, "add", "-A"],
          cwd: attempt.worktree,
          env: cleanEnv,
          replaceEnv: true,
          timeoutMs: 30_000,
        });
        if (addRes.exitCode !== 0) {
          throw new Error(addRes.stderr.trim() || `git add failed (${addRes.exitCode})`);
        }
        const commitRes = await run({
          command: "git",
          args: ["-C", attempt.worktree, "commit", "-m", title],
          cwd: attempt.worktree,
          env: cleanEnv,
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
      }

      const repoSlug = await resolveRepoSlug(run, attempt.worktree, "origin");
      if (!repoSlug) throw new Error(`cannot resolve repository slug for ${claimed.repo}`);
      resolvedSlug = repoSlug;

      const summary = formatUpdateSummary(attempt.report);
      const issueBody = `Automated dependency update prepared by Renovate.\n\n${summary}\n`;
      const issueNumber = await createIssue({
        repoSlug,
        title,
        body: issueBody,
        cwd: attempt.worktree,
      });
      createdIssueNumber = issueNumber;

      const prBody = `Closes #${issueNumber}\n\nAutomated dependency update prepared by Renovate.\n\n${summary}\n`;
      const sub = await submitJob(shipDeps, {
        worktree: attempt.worktree,
        branch: attempt.branch,
        title: `${title} (#${issueNumber})`,
        body: prBody,
        identity: {},
        autoDeps: true,
      });
      if (!sub.ok) {
        throw new Error(sub.reason);
      }
      submittedJobId = sub.id;

      submitted.push({
        repo: claimed.repo,
        attemptId: attempt.id,
        jobId: sub.id,
        issueNumber,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (createdIssueNumber !== null && resolvedSlug) {
        await closeIssue({
          repoSlug: resolvedSlug,
          issueNumber: createdIssueNumber,
          comment: `Closing automatically: dependency update submission failed (${message}).`,
          cwd: primary ?? options.queueRoot,
        });
      }
      await cleanupAttemptWorktree(run, primary, attempt.worktree, attempt.branch);
      markAttemptFailed(
        options.queueRoot,
        claimed.repo,
        attempt.id,
        message,
        nowSec(options.nowEpochSec),
      );
      failed.push({ repo: claimed.repo, error: message });
      continue;
    }

    if (submittedJobId) {
      try {
        launchWorker(options.queueRoot, submittedJobId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failed.push({ repo: claimed.repo, error: `worker launch failed: ${message}` });
      }
    }
  }
  return { submitted, failed };
}
