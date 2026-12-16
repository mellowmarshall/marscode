// oxlint-disable effecttsgo/node-builtin-import -- The submit's adversarial code review log: `--review` / `--review-thread`, its archive in the job, and its PR comment.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { reviewStatsThread } from "./reviewStatsLookup.ts";
import { buildHouseGitleaksConfig, withGitleaksConfig } from "./houseSecretScan.ts";
import { appendLog, jobDir } from "./jobStore.ts";
import {
  extractReviewSection,
  latestChildReview,
  lookupReviewThread,
  MAX_REVIEW_BYTES,
  readReviewFile,
  REVIEW_REFUSAL_HINT,
} from "./reviewLogSources.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

const MAX_COMMENT_CHARS = 60_000;
const SAFE_THREAD_ID_RE = /^[A-Za-z0-9%:_.-]{4,256}$/;

/** `--review FILE` and `--review-thread THREAD_ID`, as given on the command line. */
export interface ReviewFlags {
  readonly file?: string | undefined;
  readonly thread?: string | undefined;
}

export type ReviewSource = "file" | "thread" | "body" | "overridden";

/** What a submit records about its review in `job.json`. */
export interface JobReviewFields {
  readonly adversarial_review?: ReviewSource | undefined;
  readonly review_thread_id?: string | undefined;
}

export interface ReviewLog {
  readonly log: string;
  readonly source: Exclude<ReviewSource, "overridden">;
  readonly threadId?: string | undefined;
}

export type ParsedReviewFlags =
  | { readonly ok: true; readonly review: ReviewFlags; readonly rest: ReadonlyArray<string> }
  | { readonly ok: false; readonly reason: string };

/**
 * Takes the leading `--review`/`--review-thread` options (and `--`) off `args`, as the queue's
 * `submit` and `preflight` read them; `rest` is what follows. Any other leading option is refused.
 */
export function parseSubmitReviewFlags(
  args: ReadonlyArray<string>,
  usage = "usage: submit [--review REVIEWFILE] [--review-thread THREAD_ID] WORKTREE BRANCH TITLE BODYFILE",
  verb = "submit",
): ParsedReviewFlags {
  let file: string | undefined;
  let thread: string | undefined;
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    const next = args[i + 1];
    if (arg === "--review" || arg === "--review-thread") {
      if (!next) return { ok: false, reason: usage };
      if (arg === "--review") file = next;
      else thread = next;
      i += 2;
    } else if (arg.startsWith("--review=")) {
      file = arg.slice("--review=".length);
      if (!file) return { ok: false, reason: "--review requires a non-empty file path" };
      i += 1;
    } else if (arg.startsWith("--review-thread=")) {
      thread = arg.slice("--review-thread=".length);
      if (!thread) return { ok: false, reason: "--review-thread requires a non-empty thread ID" };
      i += 1;
    } else if (arg === "--") {
      i += 1;
      break;
    } else if (arg.startsWith("-")) {
      return { ok: false, reason: `unknown ${verb} option: ${arg} (${usage})` };
    } else {
      break;
    }
  }
  return { ok: true, review: { file, thread }, rest: args.slice(i) };
}

/**
 * The review gate checks only that a non-empty log exists: `--review FILE`, `--review-thread ID`
 * (completed, not the submitter's), the body's `## Adversarial Review` section, the submitter's
 * latest completed review child, or a review Review Stats records for this repo's worktree.
 */
export function findReviewLog(input: {
  readonly review: ReviewFlags;
  readonly bodyPath?: string | undefined;
  /** The body's text when it is already read (the submit); `bodyPath` then only names it. */
  readonly bodyText?: string | undefined;
  readonly submitterThread?: string | undefined;
  readonly t3Home?: string | undefined;
  /** The job's repo, worktree and branch: a Review Stats record of all three names its review. */
  readonly repo?: string | undefined;
  readonly branch?: string | undefined;
  readonly worktree?: string | undefined;
  /** The submitted head and its committer time: a recorded review must be of this head. */
  readonly head?: string | undefined;
  readonly headTime?: string | undefined;
}):
  | { readonly ok: true; readonly value: ReviewLog }
  | { readonly ok: false; readonly why: string } {
  const file = input.review.file;
  const reqTid = input.review.thread?.trim() ?? "";
  const hasBody = input.bodyPath !== undefined || input.bodyText !== undefined;
  if (!hasBody && !file && !reqTid) {
    return { ok: false, why: "the review gate needs a body, --review, or --review-thread" };
  }
  if (file && reqTid) {
    return {
      ok: false,
      why: "pass either --review <FILE> or --review-thread <THREAD_ID>, not both",
    };
  }
  const subTid = input.submitterThread?.trim() ?? "";
  if (reqTid) {
    if (!SAFE_THREAD_ID_RE.test(reqTid))
      return { ok: false, why: `invalid --review-thread value \`${reqTid}\`` };
    if (subTid && reqTid === subTid) {
      return {
        ok: false,
        why: `--review-thread \`${reqTid}\` matches the submitter's own thread; pass an independent review thread. ${REVIEW_REFUSAL_HINT}`,
      };
    }
  }
  if (file) {
    const raw = readReviewFile(file, "review");
    if (!raw.ok) return raw;
    if (!raw.value.trim()) {
      return { ok: false, why: `review ${file}: review log is empty. ${REVIEW_REFUSAL_HINT}` };
    }
    return { ok: true, value: { log: `${raw.value.replace(/[\r\n]+$/, "")}\n`, source: "file" } };
  }
  if (reqTid) {
    const found = lookupReviewThread(reqTid, input.t3Home);
    if (!found.ok) return { ok: false, why: `${found.why}. ${REVIEW_REFUSAL_HINT}` };
    if (subTid && found.value.threadId === subTid) {
      return {
        ok: false,
        why: `--review-thread \`${reqTid}\` resolves to the submitter's own thread \`${subTid}\`; pass an independent review thread. ${REVIEW_REFUSAL_HINT}`,
      };
    }
    return {
      ok: true,
      value: {
        log: found.value.log.slice(0, MAX_REVIEW_BYTES),
        source: "thread",
        threadId: found.value.threadId,
      },
    };
  }
  const bodyPath = input.bodyPath ?? "(body)";
  let bodyText = input.bodyText;
  if (bodyText === undefined) {
    const raw = readReviewFile(bodyPath, "body");
    if (!raw.ok) return raw;
    bodyText = raw.value;
  }
  const section = extractReviewSection(bodyText);
  if (section !== null) return { ok: true, value: { log: section, source: "body" } };
  const child = latestChildReview(subTid, input.t3Home);
  if (child.ok && child.value) {
    return {
      ok: true,
      value: {
        log: child.value.log.slice(0, MAX_REVIEW_BYTES),
        source: "thread",
        threadId: child.value.threadId,
      },
    };
  }
  const recorded =
    input.repo && input.worktree && input.branch && input.head && input.headTime
      ? reviewStatsThread({
          repo: input.repo,
          worktree: input.worktree,
          branch: input.branch,
          head: input.head,
          headTime: input.headTime,
          submitterThread: subTid,
          t3Home: input.t3Home,
        })
      : null;
  if (recorded) {
    return {
      ok: true,
      value: {
        log: recorded.log.slice(0, MAX_REVIEW_BYTES),
        source: "thread",
        threadId: recorded.threadId,
      },
    };
  }
  const extra = child.ok ? "" : ` (auto-detect failed: ${child.why})`;
  return {
    ok: false,
    why: `body ${bodyPath}: missing required adversarial code review log (no \`--review <FILE>\`, \`--review-thread <ID>\`, \`## Adversarial Review\` section, or completed delegated review thread found)${extra}. ${REVIEW_REFUSAL_HINT}`,
  };
}

export const adversarialReviewPath = (root: string, id: string) =>
  NodePath.join(jobDir(root, id), "adversarial-review.md");

/** `job.json` fields of a found review. */
export function reviewJobFields(review: ReviewLog): JobReviewFields {
  return {
    adversarial_review: review.source,
    ...(review.threadId ? { review_thread_id: review.threadId } : {}),
  };
}

/** Archives the review log beside the job, as `adversarial-review.md`. */
export function storeReviewLog(root: string, id: string, review: ReviewLog): void {
  if (review.log)
    NodeFS.writeFileSync(adversarialReviewPath(root, id), review.log, { mode: 0o600 });
}

function longestRun(text: string, ch: string): number {
  let best = 0;
  let run = 0;
  for (const c of text) {
    run = c === ch ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

/** The PR comment: the log in a fence no backtick run inside can close, truncated at 60,000 characters. */
export function formatAdversarialReviewComment(
  text: string,
  jobId: string,
  branch: string,
): string {
  // Characters as code points, as GitHub counts them.
  const chars = Array.from(text);
  const notice =
    chars.length > MAX_COMMENT_CHARS
      ? `\n\n[Truncated at ${MAX_COMMENT_CHARS.toLocaleString("en-US")} characters; full log archived in ship-queue job ${jobId} adversarial-review.md]`
      : "";
  const body =
    chars
      .slice(0, MAX_COMMENT_CHARS)
      .join("")
      .replace(/[\r\n]+$/, "") + notice;
  const fence = "`".repeat(Math.max(3, longestRun(body, "`") + 1));
  const safeBranch = branch.replace(/[\r\n]+/g, " ").trim();
  const bt = "`".repeat(longestRun(safeBranch, "`") + 1);
  const branchCode =
    safeBranch.startsWith("`") || safeBranch.endsWith("`")
      ? `${bt} ${safeBranch} ${bt}`
      : `${bt}${safeBranch}${bt}`;
  return `Adversarial code review log (ship-queue job ${jobId}, branch ${branchCode}):\n\n${fence}markdown\n${body}\n${fence}\n`;
}

/** The PR phase writes this when the job itself created the PR (not one open before it). */
export const prCreatedByJobPath = (root: string, id: string) =>
  NodePath.join(jobDir(root, id), "work", "pr-created-by-job");

/** Runs gitleaks stdin over review text before posting to a PR; fails closed on any non-zero exit or error. */
export async function reviewContainsSecret(
  deps: ShipQueueDeps,
  _cwd: string,
  text: string,
): Promise<boolean> {
  try {
    const res = await withGitleaksConfig(buildHouseGitleaksConfig(), (confPath, tempDir) =>
      deps.run({
        command: "gitleaks",
        args: [
          "stdin",
          "--no-banner",
          "--redact",
          "--ignore-gitleaks-allow",
          "--config",
          confPath,
          "--exit-code",
          "1",
        ],
        cwd: tempDir,
        stdin: text,
        timeoutMs: 15_000,
      }),
    );
    return res.exitCode !== 0;
  } catch {
    return true;
  }
}

/**
 * Posts the archived review once per job on its PR. A review read from the body is already on a
 * PR this job created (`prCreatedByJobPath`), so it is posted only onto a PR open before the job.
 */
export async function postAdversarialReview(
  deps: ShipQueueDeps,
  job: JobRecord & JobReviewFields,
  pr: number,
): Promise<void> {
  const review = adversarialReviewPath(deps.root, job.id);
  const workDir = NodePath.join(jobDir(deps.root, job.id), "work");
  const posted = NodePath.join(workDir, "adversarial-review-posted");
  let text = "";
  try {
    text = NodeFS.readFileSync(review, "utf8");
  } catch {
    return;
  }
  if (!text || NodeFS.existsSync(posted)) return;
  if (
    job.adversarial_review === "body" &&
    NodeFS.existsSync(prCreatedByJobPath(deps.root, job.id))
  ) {
    return;
  }
  if (!deps.forge.commentOnPullRequest) {
    appendLog(deps.root, job.id, `adversarial-review: no forge comments; kept at ${review}`);
    return;
  }
  const body = formatAdversarialReviewComment(text, job.id, job.branch);
  if (await reviewContainsSecret(deps, job.worktree, text)) {
    appendLog(
      deps.root,
      job.id,
      `adversarial-review: withheld from PR #${pr}: secret scanner flagged output; kept at ${review}`,
    );
    return;
  }
  const hygiene = await deps.commentHygieneScan({
    jobId: job.id,
    queueRoot: deps.root,
    worktree: job.worktree,
    repo: job.repo,
    baseSha: job.rebased_onto,
    source: "adversarial-review",
    text: body,
  });
  if (!hygiene.ok) {
    const details = hygiene.findings.length > 0 ? `\n${hygiene.findings.join("\n")}` : "";
    appendLog(
      deps.root,
      job.id,
      `adversarial-review: withheld from PR #${pr}: ${hygiene.reason}; kept at ${review}${details}`,
    );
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
    NodeFS.writeFileSync(posted, "");
    appendLog(deps.root, job.id, `adversarial-review: posted on PR #${pr}`);
  } catch {
    appendLog(
      deps.root,
      job.id,
      `adversarial-review: could not post on PR #${pr}; kept at ${review}`,
    );
  }
}
