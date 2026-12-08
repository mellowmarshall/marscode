// @effect-diagnostics nodeBuiltinImport:off globalDate:off - The playbook challenge as a pre-merge review hold: a CHALLENGED review parks for up to 30m without blocking the repo queue, until resumed or expired.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  appendLog,
  cancelRequested,
  failJob,
  isEnded,
  jobBodyPath,
  jobDir,
  jobReviewPath,
  mark,
  readJob,
  updateJob,
} from "./jobStore.ts";
import { markerValue } from "./markers.ts";
import { releaseRepoLock, tryAcquireRepoLock } from "./processLocks.ts";
import { reviewContainsSecret } from "./submitReview.ts";
import type { Clock, JobRecord, ShipQueueDeps } from "./types.ts";

const MAX_REASON_CHARS = 1_000;

export type ReviewVerdict = "pass" | "challenged" | "none";

/** The report's `PLAYBOOK REVIEW: <label>`: a failing label challenges; no review never does. */
export function reviewVerdict(report: string): ReviewVerdict {
  const label = /^PLAYBOOK REVIEW: (.+)$/m.exec(report)?.[1]?.trim() ?? "";
  if (label === "PASS") return "pass";
  if (label === "CHALLENGED" || label === "REJECTED BUDGET REASON") return "challenged";
  return "none";
}

export const overrideRequestPath = (root: string, id: string) =>
  NodePath.join(jobDir(root, id), "override");

export function isParkedOnChallenge(job: JobRecord): boolean {
  return job.state === "waiting" && job.waiting_for === "challenge";
}

export function hasPendingChallengeResume(root: string, id: string): boolean {
  return NodeFS.existsSync(overrideRequestPath(root, id));
}

/** True while a held job needs no worker action right now (no cancel, no pending resume, unexpired). */
export function isChallengeHoldIdle(deps: ShipQueueDeps, job: JobRecord): boolean {
  if (!isParkedOnChallenge(job)) return false;
  if (cancelRequested(deps.root, job.id)) return false;
  if (hasPendingChallengeResume(deps.root, job.id)) return false;
  if (challengeUnanswered(deps, job)) return false;
  return true;
}

/**
 * `ship-queue resume JOB --reason WHY` (and legacy alias `override`): the agent resumes a job held
 * on its CHALLENGED review. Safe to retry when a resume is already pending or already active.
 */
export function requestChallengeOverride(
  root: string,
  id: string,
  rawReason: string,
  clock: Clock,
): { readonly ok: boolean; readonly message: string } {
  const job = readJob(root, id);
  if (!job) return { ok: false, message: `no such job: ${id}` };
  if (isEnded(job)) return { ok: false, message: `job ${id} already ended (${job.state})` };
  if (!isParkedOnChallenge(job)) {
    if (job.challenge_override) {
      return { ok: true, message: `job ${id}: already resumed; watching` };
    }
    return { ok: false, message: `job ${id} is not on hold for a CHALLENGED playbook review` };
  }
  if (hasPendingChallengeResume(root, id)) {
    return { ok: true, message: `job ${id}: resume already pending; watching` };
  }
  const reason = markerValue(rawReason).slice(0, MAX_REASON_CHARS);
  if (!reason) return { ok: false, message: "resume needs a written --reason" };
  if (!insideOverrideWindow(job, clock.now())) {
    return {
      ok: false,
      message: `job ${id}: the ${formatChallengeWaitLabel()} review hold is over; it fails as challenged. Fix the findings and resubmit`,
    };
  }
  NodeFS.writeFileSync(
    overrideRequestPath(root, id),
    `${JSON.stringify({ reason, at: clock.now() })}\n`,
  );
  // The worker may have ended the job (window over) between the read above and this write.
  const after = readJob(root, id);
  if (!after || isEnded(after)) {
    NodeFS.rmSync(overrideRequestPath(root, id), { force: true });
    return {
      ok: false,
      message: `job ${id} ended (${after?.reason ?? "challenged"}) before the resume landed; evaluate the findings, then resubmit`,
    };
  }
  return {
    ok: true,
    message: `job ${id}: resume recorded; watching until completion`,
  };
}

export function overrideBodySection(reason: string): string {
  return `## Playbook challenge overridden\n\n${reason}\n`;
}

/** How long a CHALLENGED job stays on hold for `ship-queue resume` before expiring as challenged (30m). */
export const CHALLENGE_WAIT_MS = 30 * 60_000;

export function formatChallengeWaitLabel(ms = CHALLENGE_WAIT_MS): string {
  return ms % 60_000 === 0 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`;
}

const HOLD_INSTRUCTION_HEADING = "HOLD INSTRUCTION:";

export function challengeHoldInstruction(id: string): string {
  return `This job has been placed on hold pending your review (${formatChallengeWaitLabel()} TTL). Evaluate each finding. Answer the question "what would a high level SWE do here?"; if you agree with the severity, cancel your job (\`ship-queue cancel ${id}\`), make the appropriate change, and resubmit along with your answer. When in question, favor simplifying the build to its core objective over adding additional coverage or complexity. If you disagree with the findings or they are low-value, use \`ship-queue resume ${id} --reason "<brief rationale>"\` to resume the merge (this also watches until completion).`;
}

export function withoutHoldInstruction(report: string): string {
  const at = report.indexOf(`\n${HOLD_INSTRUCTION_HEADING}`);
  return at < 0 ? report : report.slice(0, at);
}

/** True when AT (ISO) falls inside the job's override window (from its CHALLENGED mark). */
function insideOverrideWindow(job: JobRecord, at: string): boolean {
  const since = job.waiting_since ? Date.parse(job.waiting_since) : Number.NaN;
  const when = Date.parse(at);
  return Number.isFinite(since) && Number.isFinite(when) && when - since < CHALLENGE_WAIT_MS;
}

/** Overrides the queue accepted, one JSON line each: Review Stats read this, not every job. */
export const challengeOverrideIndexPath = (root: string) =>
  NodePath.join(root, "challenge-overrides.jsonl");

/** `git patch-id` of the job's change on its base; falls back to tree OID for empty/binary diffs so resume never loops. */
async function changePatchId(deps: ShipQueueDeps, job: JobRecord, onto: string, tip: string) {
  const res = await deps.run({
    command: "bash",
    args: ["-c", 'git diff --no-color "$1" "$2" | git patch-id --stable', "--", onto, tip],
    cwd: job.worktree,
  });
  const patchId = res.exitCode === 0 ? (res.stdout.trim().split(/\s+/)[0] ?? "") : "";
  if (patchId) return patchId;
  const tree = await deps.run({
    command: "git",
    args: ["-C", job.worktree, "rev-parse", `${tip}^{tree}`],
    cwd: job.worktree,
  });
  const treeOid = tree.exitCode === 0 ? tree.stdout.trim() : "";
  return treeOid ? `tree:${treeOid}` : `tip:${tip}`;
}

/** True when the rebased commit still matches the patch-id already resumed by the agent. */
export async function overrideMatchesPatch(
  deps: ShipQueueDeps,
  job: JobRecord,
  rebase: { readonly onto: string; readonly head: string },
): Promise<boolean> {
  const override = job.challenge_override;
  if (!override?.patch) return false;
  const patch = await changePatchId(deps, job, rebase.onto, rebase.head);
  return Boolean(patch && override.patch === patch);
}

/** A PR opened before the override never got the body section, so it gets the reason as a comment. */
export async function postOverrideComment(
  deps: ShipQueueDeps,
  job: JobRecord,
  pr: number,
): Promise<void> {
  const override = job.challenge_override;
  if (!override || !deps.forge.commentOnPullRequest) return;
  const key = `${pr}.${override.at.replace(/[^0-9A-Za-z]/g, "")}`;
  const posted = NodePath.join(jobDir(deps.root, job.id), "work", `override-posted.${key}`);
  if (NodeFS.existsSync(posted)) return;
  const body = overrideBodySection(override.reason);
  if (await reviewContainsSecret(deps, job.worktree, body)) {
    appendLog(
      deps.root,
      job.id,
      `override: withheld from PR #${pr}: secret scanner flagged output`,
    );
    return;
  }
  const hygiene = await deps.commentHygieneScan({
    jobId: job.id,
    queueRoot: deps.root,
    worktree: job.worktree,
    repo: job.repo,
    baseSha: job.rebased_onto,
    source: "challenge-override",
    text: body,
  });
  if (!hygiene.ok) {
    const details = hygiene.findings.length > 0 ? `\n${hygiene.findings.join("\n")}` : "";
    appendLog(deps.root, job.id, `override: withheld from PR #${pr}: ${hygiene.reason}${details}`);
    return;
  }
  try {
    await deps.forge.commentOnPullRequest({
      cwd: job.worktree,
      repo: job.repo,
      number: pr,
      body,
    });
    NodeFS.mkdirSync(NodePath.dirname(posted), { recursive: true });
    NodeFS.writeFileSync(posted, "");
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    appendLog(deps.root, job.id, `override: could not comment on PR #${pr}: ${why}`);
  }
}

/**
 * Takes a pending override: the job log, the record, and the PR body all carry its reason. The
 * house stages run again, so §16 hygiene reads the body with the reason in it before the PR
 * phase makes it public.
 */
export function takeChallengeOverride(deps: ShipQueueDeps, job: JobRecord): boolean {
  const file = overrideRequestPath(deps.root, job.id);
  let request: { readonly reason?: unknown; readonly at?: unknown };
  try {
    request = JSON.parse(NodeFS.readFileSync(file, "utf8")) as typeof request;
  } catch {
    return false;
  }
  const reason = typeof request.reason === "string" ? markerValue(request.reason) : "";
  if (!reason) {
    NodeFS.rmSync(file, { force: true });
    return false;
  }
  const at = typeof request.at === "string" ? request.at : deps.clock.now();
  // A request made in time counts even when the worker reads it after the window; a late one
  // never does.
  if (!insideOverrideWindow(job, at)) {
    NodeFS.rmSync(file, { force: true });
    appendLog(
      deps.root,
      job.id,
      `resume requested at ${at}, after the ${formatChallengeWaitLabel()} hold; ignored`,
    );
    return false;
  }
  const bodyFile = jobBodyPath(deps.root, job.id);
  const body = NodeFS.readFileSync(bodyFile, "utf8").trimEnd();
  NodeFS.writeFileSync(bodyFile, `${body}\n\n${overrideBodySection(reason)}`, "utf8");
  updateJob(deps.root, job.id, {
    challenge_override: {
      reason,
      at,
      patch: job.challenged_patch,
      comment: Boolean(job.pr),
      tip: job.challenged_tip,
    },
    challenged_tip: undefined,
    challenged_patch: undefined,
    house_tip: undefined,
    state: "running",
    waiting_for: undefined,
    waiting_since: undefined,
  });
  mark(deps.root, job.id, `OVERRIDDEN job=${job.id} reason=${reason}`);
  // Only now: until the job is running again, the request file tells readers an override is
  // pending.
  NodeFS.rmSync(file, { force: true });
  if (job.challenged_tip) {
    NodeFS.appendFileSync(
      challengeOverrideIndexPath(deps.root),
      `${JSON.stringify({ repo: job.repo, tip: job.challenged_tip, job: job.id, at })}\n`,
    );
  }
  return true;
}

/** The override window is over: the job fails (reason=challenged) and leaves the queue. */
export function challengeUnanswered(deps: ShipQueueDeps, job: JobRecord): boolean {
  const since = job.waiting_since ? Date.parse(job.waiting_since) : Number.NaN;
  const now = Date.parse(deps.clock.now());
  return Number.isFinite(since) && Number.isFinite(now) && now - since >= CHALLENGE_WAIT_MS;
}

/**
 * After the review: a CHALLENGED verdict holds the job for the override window, unless the agent
 * overrode a review of this same change (a rebase keeps it; a new commit does not). Anything
 * else, a missing review included, goes on.
 */
export async function challengeGate(
  deps: ShipQueueDeps,
  job: JobRecord,
  rebase: { readonly onto: string; readonly head: string },
): Promise<"go" | "wait"> {
  const reportPath = jobReviewPath(deps.root, job.id);
  let report = "";
  try {
    report = NodeFS.readFileSync(reportPath, "utf8");
  } catch {
    return "go";
  }
  if (reviewVerdict(report) !== "challenged") return "go";
  const patch = await changePatchId(deps, job, rebase.onto, rebase.head);
  const override = job.challenge_override;
  if (override && patch && override.patch === patch) {
    appendLog(
      deps.root,
      job.id,
      `playbook review CHALLENGED ${rebase.head.slice(0, 12)}; shipping on the agent's override: ${override.reason}`,
    );
    return "go";
  }
  updateJob(deps.root, job.id, {
    state: "waiting",
    waiting_for: "challenge",
    waiting_since: deps.clock.now(),
    challenged_tip: rebase.head,
    challenged_patch: patch || undefined,
  });
  const instruction = challengeHoldInstruction(job.id);
  NodeFS.writeFileSync(
    reportPath,
    `${withoutHoldInstruction(report).trimEnd()}\n\n${HOLD_INSTRUCTION_HEADING}\n${instruction}\n`,
    "utf8",
  );
  mark(deps.root, job.id, `CHALLENGED job=${job.id} report=${reportPath}`);
  appendLog(deps.root, job.id, instruction);
  return "wait";
}

/**
 * A resubmit of a challenged job's branch replaces it: the old job ends under its repo's landing
 * lock, so no worker is advancing it meanwhile. False when another worker holds the lock.
 */
export function supersedeChallengedJob(deps: ShipQueueDeps, job: JobRecord): boolean {
  if (!tryAcquireRepoLock(deps.root, job.repo, deps.self, deps.isProcessAlive)) return false;
  try {
    const fresh = readJob(deps.root, job.id);
    if (!fresh || isEnded(fresh)) return true;
    if (!isParkedOnChallenge(fresh)) return false;
    appendLog(deps.root, job.id, `superseded by a new submit of ${job.branch}`);
    failJob(deps.root, job.id, "superseded", deps.clock);
    return true;
  } finally {
    releaseRepoLock(deps.root, job.repo, deps.self);
  }
}
