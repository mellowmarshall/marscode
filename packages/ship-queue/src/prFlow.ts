// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Push, pull request, review comment, and merge phases of a job: each records its exit as a marker.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { postOverrideComment, withoutHoldInstruction } from "./challengeGate.ts";
import { git } from "./gitQueries.ts";
import {
  appendLog,
  jobBodyPath,
  jobDir,
  jobReviewPath,
  mark,
  recordRemoteBranchTip,
  requireJob,
  updateJob,
} from "./jobStore.ts";
import { checkPreconditions } from "./landPreconditions.ts";
import { markerValue } from "./markers.ts";
import { runMergeGate } from "./mergeGate.ts";
import { recordPush } from "./rebaseEngine.ts";
import { readShipDeclaration, runMergeStep } from "./shipSteps.ts";
import { postAdversarialReview, prCreatedByJobPath, reviewContainsSecret } from "./submitReview.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

const MAX_REVIEW_COMMENT_CHARS = 60_000;

export function formatReviewComment(tipSha: string, jobId: string, reviewText: string): string {
  const body = reviewText.slice(0, MAX_REVIEW_COMMENT_CHARS).trimEnd();
  let fence = "```";
  while (body.includes(fence)) fence += "`";
  return `Playbook review of ${tipSha.slice(0, 12)} (ship-queue job ${jobId}):\n\n${fence}text\n${body}\n${fence}\n`;
}

/** Posts `declaration-challenge.txt` once per reviewed tip onto the PR (advisory, never fatal). */
export async function postReviewComment(
  deps: ShipQueueDeps,
  job: JobRecord,
  pr: number,
  tipSha: string,
): Promise<void> {
  if (!deps.forge.commentOnPullRequest) return;
  const reviewFile = jobReviewPath(deps.root, job.id);
  let reviewText = "";
  try {
    reviewText = withoutHoldInstruction(NodeFS.readFileSync(reviewFile, "utf8")).trim();
  } catch {
    return;
  }
  if (!reviewText) return;
  const workDir = NodePath.join(jobDir(deps.root, job.id), "work");
  const markerPath = NodePath.join(workDir, `review-posted.${tipSha}`);
  if (NodeFS.existsSync(markerPath)) return;
  const body = formatReviewComment(tipSha, job.id, reviewText);
  if (await reviewContainsSecret(deps, job.worktree, reviewText)) {
    appendLog(deps.root, job.id, `review: withheld from PR #${pr}: secret scanner flagged output`);
    return;
  }
  const hygiene = await deps.commentHygieneScan({
    jobId: job.id,
    queueRoot: deps.root,
    worktree: job.worktree,
    repo: job.repo,
    baseSha: job.rebased_onto,
    source: "playbook-review",
    text: body,
  });
  if (!hygiene.ok) {
    const details = hygiene.findings.length > 0 ? `\n${hygiene.findings.join("\n")}` : "";
    appendLog(deps.root, job.id, `review: withheld from PR #${pr}: ${hygiene.reason}${details}`);
    return;
  }
  try {
    await deps.forge.commentOnPullRequest({
      cwd: job.worktree,
      repo: job.repo,
      number: pr,
      body,
    });
    NodeFS.mkdirSync(workDir, { recursive: true });
    NodeFS.writeFileSync(markerPath, "");
    appendLog(deps.root, job.id, `review: posted on PR #${pr}`);
  } catch (err) {
    appendLog(
      deps.root,
      job.id,
      `review: could not post on PR #${pr}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export type PhaseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

/**
 * Pushes the rebased head with a lease on the tip the remote had when the rebase read it, so a
 * push racing someone else's never overwrites their commits.
 */
export async function pushPhase(
  deps: ShipQueueDeps,
  job: JobRecord,
  head: string,
  expectedRemoteTip: string | null,
): Promise<PhaseResult<string>> {
  const lease = `--force-with-lease=refs/heads/${job.branch}:${expectedRemoteTip ?? ""}`;
  const res = await git(deps.run, job.worktree, [
    "push",
    "--porcelain",
    lease,
    job.remote,
    `${head}:refs/heads/${job.branch}`,
  ]);
  appendLog(deps.root, job.id, `${res.stdout}${res.stderr}`);
  updateJob(deps.root, job.id, {
    push_exit: res.exitCode,
    ...(res.exitCode === 0 ? { pushed_sha: head } : {}),
  });
  mark(deps.root, job.id, `PUSH_EXIT=${res.exitCode}`);
  if (res.exitCode !== 0) return { ok: false, reason: "push" };
  recordPush(deps.root, job.repo, job.branch, head);
  if (job.origin_environment_id) {
    recordRemoteBranchTip(deps.root, job.repo, job.branch, head);
  }
  let track = await git(deps.run, job.worktree, [
    "branch",
    `--set-upstream-to=${job.remote}/${job.branch}`,
    job.branch,
  ]);
  for (let attempt = 1; attempt < 3 && track.exitCode !== 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, attempt * 100));
    track = await git(deps.run, job.worktree, [
      "branch",
      `--set-upstream-to=${job.remote}/${job.branch}`,
      job.branch,
    ]);
  }
  if (track.exitCode !== 0) {
    appendLog(
      deps.root,
      job.id,
      `upstream tracking note: could not set ${job.branch} -> ${job.remote}/${job.branch}: ${track.stderr.trim()}`,
    );
  }
  return { ok: true, value: head };
}

export async function pullRequestPhase(
  deps: ShipQueueDeps,
  job: JobRecord,
): Promise<PhaseResult<number>> {
  if (job.pr) return { ok: true, value: job.pr };
  try {
    const existing = await deps.forge.findOpenPullRequest({
      cwd: job.worktree,
      repo: job.repo,
      head: job.branch,
    });
    if (existing) await postOverrideComment(deps, job, existing.number);
    let pr = existing;
    if (!pr) {
      const body = NodeFS.readFileSync(jobBodyPath(deps.root, job.id), "utf8");
      if (await reviewContainsSecret(deps, job.worktree, body)) {
        appendLog(deps.root, job.id, "pr_create refused: secret scanner flagged PR body");
        return { ok: false, reason: "pr_body_secret" };
      }
      // A review taken from the body is never posted onto a PR this job made (submit --review rules).
      const marker = prCreatedByJobPath(deps.root, job.id);
      NodeFS.mkdirSync(NodePath.dirname(marker), { recursive: true });
      NodeFS.writeFileSync(marker, "");
      pr = await deps.forge.createPullRequest({
        cwd: job.worktree,
        repo: job.repo,
        head: job.branch,
        base: job.base_branch,
        title: job.title,
        body,
      });
    }
    updateJob(deps.root, job.id, { pr: pr.number });
    mark(deps.root, job.id, `PR=${pr.number}`);
    return { ok: true, value: pr.number };
  } catch (err) {
    appendLog(deps.root, job.id, err instanceof Error ? err.message : String(err));
    return { ok: false, reason: "pr_create" };
  }
}

const MAX_MERGE_RETRIES = 5;
const TRANSIENT_WAIT_MS = 60_000;
const DIRECT_PUSH_RETRY_RE = /\b(?:non-fast-forward|fetch first|cannot lock ref)\b/i;
const DIRECT_PUSH_PROTECTED_RE =
  /\b(?:GH006|GH013)\b|protected branch|repository rule violations|through a pull request|required status check/i;

export type DirectPushResult =
  | { readonly kind: "landed" }
  | { readonly kind: "retry" }
  | { readonly kind: "fallback_pr" }
  | { readonly kind: "fail"; readonly reason: string };

export type DeliveryResult =
  | { readonly kind: "merged"; readonly pr: number }
  | { readonly kind: "retry" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "fail"; readonly reason: string };

export async function directFastForwardPushPhase(
  deps: ShipQueueDeps,
  job: JobRecord,
  rebase: { readonly onto: string; readonly head: string },
): Promise<DirectPushResult> {
  const decl = await readShipDeclaration(deps, job, rebase.head);
  if (decl) {
    const before = await checkPreconditions(deps, job, decl, rebase, 0);
    if (before.kind !== "hold") return before.kind === "wait" ? { kind: "retry" } : before;
    const gate = await runMergeGate(deps, job, decl, rebase, 0);
    if (gate.kind === "wait") return { kind: "retry" };
    if (gate.kind === "fail") return { kind: "fail", reason: gate.reason };
    if (decl.mergeGate.trim()) {
      const after = await checkPreconditions(deps, requireJob(deps.root, job.id), decl, rebase, 0);
      if (after.kind !== "hold") return after.kind === "wait" ? { kind: "retry" } : after;
    }
  }
  const res = await git(deps.run, job.worktree, [
    "push",
    "--porcelain",
    job.remote,
    `${rebase.head}:refs/heads/${job.base_branch}`,
  ]);
  const output = `${res.stdout}${res.stderr}`;
  appendLog(deps.root, job.id, output);
  if (res.exitCode === 0) {
    updateJob(deps.root, job.id, {
      push_exit: 0,
      pushed_sha: rebase.head,
      merge_exit: 0,
    });
    mark(deps.root, job.id, "PUSH_EXIT=0");
    mark(deps.root, job.id, "MERGE_EXIT=0");
    return { kind: "landed" };
  }
  if (DIRECT_PUSH_RETRY_RE.test(output)) {
    const latest = requireJob(deps.root, job.id);
    const retries = (latest.merge_retries ?? 0) + 1;
    if (retries > MAX_MERGE_RETRIES) {
      updateJob(deps.root, job.id, { push_exit: res.exitCode });
      mark(deps.root, job.id, `PUSH_EXIT=${res.exitCode}`);
      return { kind: "fail", reason: `direct_push: base moved ${retries} times` };
    }
    updateJob(deps.root, job.id, { merge_retries: retries });
    appendLog(deps.root, job.id, "direct push rejected (base moved); rebasing and retrying");
    return { kind: "retry" };
  }
  if (DIRECT_PUSH_PROTECTED_RE.test(output)) {
    appendLog(
      deps.root,
      job.id,
      "direct push refused by remote branch protection; falling back to pull request",
    );
    return { kind: "fallback_pr" };
  }
  updateJob(deps.root, job.id, { push_exit: res.exitCode });
  mark(deps.root, job.id, `PUSH_EXIT=${res.exitCode}`);
  return { kind: "fail", reason: "push" };
}

export async function deliverRebasedHead(
  deps: ShipQueueDeps,
  id: string,
  rebase: { readonly onto: string; readonly head: string; readonly remoteTip: string | null },
  cancelled: () => boolean,
): Promise<DeliveryResult> {
  const current = requireJob(deps.root, id);
  if (current.auto_deps && !current.pr) {
    const direct = await directFastForwardPushPhase(deps, current, rebase);
    if (direct.kind === "landed") return { kind: "merged", pr: 0 };
    if (direct.kind === "retry") return { kind: "retry" };
    if (direct.kind === "fail") return { kind: "fail", reason: direct.reason };
    if (cancelled()) return { kind: "cancelled" };
  }

  const push = await pushPhase(deps, requireJob(deps.root, id), rebase.head, rebase.remoteTip);
  if (!push.ok) return { kind: "fail", reason: push.reason };
  if (cancelled()) return { kind: "cancelled" };

  const pr = await pullRequestPhase(deps, requireJob(deps.root, id));
  if (!pr.ok) return { kind: "fail", reason: pr.reason };
  const overridden = requireJob(deps.root, id);
  if (overridden.challenge_override?.comment) await postOverrideComment(deps, overridden, pr.value);
  await postReviewComment(deps, requireJob(deps.root, id), pr.value, rebase.head);
  await postAdversarialReview(deps, requireJob(deps.root, id), pr.value);
  if (cancelled()) return { kind: "cancelled" };

  const merge = await landPhase(deps, requireJob(deps.root, id), pr.value, rebase);
  if (merge.kind === "retry") return { kind: "retry" };
  if (merge.kind === "fail") return { kind: "fail", reason: merge.reason };
  return { kind: "merged", pr: pr.value };
}

export type LandResult =
  | { readonly kind: "merged" }
  | { readonly kind: "retry" }
  | { readonly kind: "fail"; readonly reason: string };

/**
 * Runs the declared `ship_merge_gate`, then merges through the repo's declared `ship_merge` when it
 * has one, else through the forge. A gate waiting for a CI host, or a declared merge's 75 (base
 * moved) or 76 (transient), leaves the job to land again next tick.
 */
export async function landPhase(
  deps: ShipQueueDeps,
  job: JobRecord,
  pr: number,
  rebase: { readonly onto: string; readonly head: string },
): Promise<LandResult> {
  const decl = await readShipDeclaration(deps, job, rebase.head);
  if (decl) {
    // The preconditions hold before the gate, and again after it (a lease taken meanwhile).
    const before = await checkPreconditions(deps, job, decl, rebase, pr);
    if (before.kind !== "hold") return before.kind === "wait" ? { kind: "retry" } : before;
    const gate = await runMergeGate(deps, job, decl, rebase, pr);
    if (gate.kind === "wait") return { kind: "retry" };
    if (gate.kind === "fail") return { kind: "fail", reason: gate.reason };
    if (decl.mergeGate.trim()) {
      const after = await checkPreconditions(deps, requireJob(deps.root, job.id), decl, rebase, pr);
      if (after.kind !== "hold") return after.kind === "wait" ? { kind: "retry" } : after;
    }
  }
  if (!decl?.merge.trim()) {
    const merged = await mergePhase(deps, job, pr, rebase.head);
    return merged.ok ? { kind: "merged" } : { kind: "fail", reason: merged.reason };
  }
  const out = await runMergeStep(deps, job, decl, rebase, pr);
  appendLog(deps.root, job.id, out.output);
  if (out.kind === "retry") {
    const retries = (job.merge_retries ?? 0) + 1;
    if (retries > MAX_MERGE_RETRIES) {
      return {
        kind: "fail",
        reason: `merge pr=${pr}: ship_merge exit ${out.exit} ${retries} times`,
      };
    }
    const backoff =
      out.exit === 76
        ? { retry_after: new Date(Date.parse(deps.clock.now()) + TRANSIENT_WAIT_MS).toISOString() }
        : {};
    updateJob(deps.root, job.id, { merge_retries: retries, ...backoff });
    const why = out.exit === 75 ? "the base moved" : "a transient forge failure";
    appendLog(deps.root, job.id, `ship_merge exit ${out.exit} (${why}); the job lands again`);
    return { kind: "retry" };
  }
  const exit = out.kind === "merged" ? 0 : out.exit;
  updateJob(deps.root, job.id, { merge_exit: exit });
  mark(deps.root, job.id, `MERGE_EXIT=${exit}`);
  if (out.kind === "merged") return { kind: "merged" };
  const why = markerValue(out.why).slice(0, 200);
  return { kind: "fail", reason: `merge pr=${pr}${why ? `: ${why}` : ""}` };
}

export async function mergePhase(
  deps: ShipQueueDeps,
  job: JobRecord,
  pr: number,
  head: string,
): Promise<PhaseResult<void>> {
  let exitCode: number;
  let message: string;
  try {
    ({ exitCode, message } = await deps.forge.mergePullRequest({
      cwd: job.worktree,
      repo: job.repo,
      number: pr,
      headSha: head,
      title: job.title,
    }));
  } catch (err) {
    exitCode = 1;
    message = err instanceof Error ? err.message : String(err);
  }
  appendLog(deps.root, job.id, message);
  updateJob(deps.root, job.id, { merge_exit: exitCode });
  mark(deps.root, job.id, `MERGE_EXIT=${exitCode}`);
  if (exitCode !== 0) {
    const first = markerValue(message.split("\n")[0] ?? "").slice(0, 200);
    return { ok: false, reason: `merge pr=${pr}${first ? `: ${first}` : ""}` };
  }
  return { ok: true, value: undefined };
}
