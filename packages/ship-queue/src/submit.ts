// oxlint-disable effecttsgo/node-builtin-import -- Submit gates: a branch's checks before it takes a place in its repo's queue.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { isPrivateRepoHygieneEnforced } from "@t3tools/hygiene";

import { isParkedOnChallenge, supersedeChallengedJob } from "./challengeGate.ts";
import { declaredDeployTargets, hasAnyDeployTarget } from "./deployState.ts";
import {
  createJob,
  isEnded,
  listJobIds,
  mark,
  readJob,
  readRegistration,
  writeRegistration,
} from "./jobStore.ts";
import { parseShipDeclaration, type ShipDeclaration } from "./declaration.ts";
import { readShipConfAtCommit } from "./declarationFile.ts";
import {
  currentBranch,
  gitOut,
  isAncestor,
  primaryOf,
  remoteUrl,
  resolveBaseBranch,
  resolveRepoSlug,
  revParse,
  worktreeChanges,
} from "./gitQueries.ts";
import { junkAllowProblem } from "./junkGate.ts";
import { isPrivateVisibility } from "./repoVisibility.ts";
import {
  findReviewLog,
  reviewJobFields,
  storeReviewLog,
  type JobReviewFields,
  type ReviewFlags,
  type ReviewLog,
} from "./submitReview.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";
import { readCurrentWorkerVersion, withVersionsLock } from "./workerVersion.ts";

// GitHub refuses bodies over 65,536 characters; the stamp's room is held back at submit.
const BODY_LIMIT = 65_536;
const BODY_STAMP_ROOM = 1_024;
const CLOSING_ISSUE_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:[\w.-]+\/[\w.-]+)?#\d+\b/i;
/** Failures that judged the branch's own work; a cancel or a lost watcher never counts. */
const PREMISE_REASONS = ["rebase_conflict", "house", "push", "merge"];

export type StampAudience = "public" | "private";

export interface AgentIdentity {
  readonly session?: string | undefined;
  readonly thread?: string | undefined;
}

export interface SubmitInput {
  readonly worktree: string;
  readonly branch: string;
  readonly title: string;
  readonly body: string;
  readonly identity: AgentIdentity;
  readonly remote?: string | undefined;
  /**
   * The adversarial review gate (`--review` / `--review-thread`). The CLI always passes it, so
   * every `ship-queue submit` presents a review log; an engine caller that omits it skips the gate.
   */
  readonly review?: SubmitReviewInput | undefined;
  /** Pre-resolved review log supplied by a trusted server receiver for a PeerLink-forwarded submit. */
  readonly resolvedReview?: ReviewLog | undefined;
  /** Originating peer environment ID for a PeerLink-forwarded submit. */
  readonly originEnvironmentId?: string | undefined;
  /** Authenticated PeerLink session ID for a PeerLink-forwarded submit. */
  readonly originSessionId?: string | undefined;
  readonly autoDeps?: boolean | undefined;
}

export interface SubmitReviewInput extends ReviewFlags {
  /** The body file's path, named in a refusal. */
  readonly bodyPath?: string | undefined;
  /** T3's home (`$T3CODE_HOME`), where a review thread is looked up. */
  readonly t3Home?: string | undefined;
}

export type SubmitResult =
  | {
      readonly ok: true;
      readonly id: string;
      readonly record: JobRecord;
      readonly warnings: string[];
    }
  | { readonly ok: false; readonly reason: string };

export function bodyProblem(
  body: string,
  options?: { readonly requireIssue?: boolean | undefined },
): string | null {
  const chars = Array.from(body).length;
  if (chars > BODY_LIMIT - BODY_STAMP_ROOM) {
    return `body is ${chars} characters; GitHub allows ${BODY_LIMIT} and the stamp needs ${BODY_STAMP_ROOM}`;
  }
  if (/\[no-issue\]/i.test(body)) {
    return "[no-issue] is not allowed; open an issue describing your changes and reference it with 'Closes #N'";
  }
  if (options?.requireIssue !== false && !CLOSING_ISSUE_RE.test(body)) {
    return "body names no issue; write 'Closes #N' for the issue this work completes";
  }
  return null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The submitter's provenance, appended once so the PR and its merge commit never drop it. A
 * public (or unknown) repo gets only opaque UUIDs (PLAYBOOK §16 `agent-session-ids`).
 */
export function stampBody(body: string, identity: AgentIdentity, audience: StampAudience): string {
  const visible = (value: string | undefined) => {
    const id = value?.trim() ?? "";
    return audience === "private" || UUID_RE.test(id) ? id : "";
  };
  const lines: string[] = [];
  for (const [key, id] of [
    ["Agent Session", visible(identity.session)],
    ["Agent Thread", visible(identity.thread)],
  ] as const) {
    if (id && !body.includes(`${key}: ${id}`)) lines.push(`${key}: ${id}`);
  }
  if (lines.length === 0) return body;
  return `${body.replace(/\s+$/, "")}\n\n${lines.join("\n")}\n`;
}

function premiseReasonKey(reason: string | undefined): string | null {
  if (!reason) return null;
  const head = reason.split(/[\s:]/)[0] ?? "";
  return PREMISE_REASONS.some((gate) => head === gate || head.startsWith(`${gate}_`))
    ? reason
    : null;
}

/**
 * Two ended jobs of a branch failing at one gate in a row: the third submit states the belief
 * behind its fix under `## Premise`.
 */
export function premiseProblem(
  root: string,
  repo: string,
  branch: string,
  body: string,
): string | null {
  const ended = listJobIds(root)
    .map((id) => readJob(root, id))
    .filter((job): job is JobRecord => job !== null && job.repo === repo && job.branch === branch)
    .filter(isEnded);
  const lastTwo = ended.slice(-2);
  if (lastTwo.length < 2 || lastTwo.some((job) => job.state !== "failed")) return null;
  const [a, b] = lastTwo.map((job) => premiseReasonKey(job.reason));
  if (!a || a !== b) return null;
  if (/^## Premise\s*$/m.test(body)) return null;
  return `the last two jobs of ${branch} failed with "${a}"; state the premise of this fix under '## Premise' (Premise:, Test:, Result:)`;
}

function openJobs(root: string): JobRecord[] {
  return listJobIds(root, { open: true })
    .map((id) => readJob(root, id))
    .filter((job): job is JobRecord => job !== null && !isEnded(job));
}

async function stackedOn(
  deps: ShipQueueDeps,
  worktree: string,
  branch: string,
  repo: string,
  baseRef: string,
): Promise<string | null> {
  for (const other of openJobs(deps.root)) {
    if (other.repo !== repo || other.branch === branch || !other.head_sha) continue;
    if (await isAncestor(deps.run, worktree, other.head_sha, baseRef)) continue;
    if (await isAncestor(deps.run, worktree, other.head_sha, branch)) return other.branch;
  }
  return null;
}

/** What a submit's checks resolve: everything a job record needs, before it is created. */
export interface CheckedSubmission {
  readonly repo: string;
  readonly primary: string;
  readonly worktree: string;
  readonly remote: string;
  readonly remoteUrl: string;
  readonly baseBranch: string;
  /** The base commit the job ships onto as of now (`remote/baseBranch`). */
  readonly baseSha: string;
  readonly headSha: string;
  readonly decl: ShipDeclaration | null;
  /** Open jobs of the branch stopped on a CHALLENGED review, which this submit replaces. */
  readonly challenged: ReadonlyArray<JobRecord>;
}

export type CheckResult =
  | { readonly ok: true; readonly value: CheckedSubmission }
  | { readonly ok: false; readonly reason: string };

/**
 * The submit's checks of the worktree, the branch, the repo and (when given) the body, shared by
 * `submit` and `preflight`. A preflight passes no title or body to skip their checks.
 */
export async function checkSubmission(
  deps: ShipQueueDeps,
  input: {
    readonly worktree: string;
    readonly branch: string;
    readonly title?: string | undefined;
    readonly body?: string | undefined;
    readonly remote?: string | undefined;
    readonly autoDeps?: boolean | undefined;
  },
): Promise<CheckResult> {
  const refuse = (reason: string): CheckResult => ({ ok: false, reason });
  const remote = input.remote ?? "origin";
  const worktree = NodePath.resolve(input.worktree);
  const dotGit = NodePath.join(worktree, ".git");
  if (!NodeFS.existsSync(dotGit)) return refuse(`not a git checkout: ${worktree}`);
  if (!NodeFS.statSync(dotGit).isFile()) {
    return refuse(
      `${worktree} is a primary checkout, not a worktree: ship from your own worktree on its own branch`,
    );
  }
  if (input.title !== undefined && !input.title.trim()) return refuse("empty title");
  if (input.body !== undefined) {
    const bodyWhy = bodyProblem(input.body, { requireIssue: !input.autoDeps });
    if (bodyWhy) return refuse(bodyWhy);
  }

  const repo = await resolveRepoSlug(deps.run, worktree, remote);
  if (!repo) return refuse(`cannot resolve the repository from remote '${remote}' of ${worktree}`);
  const baseBranch = await resolveBaseBranch(deps.run, worktree, remote);
  if ([baseBranch, "main", "master"].includes(input.branch)) {
    return refuse(`a job is one branch on its own worktree, never ${input.branch}`);
  }
  const onBranch = await currentBranch(deps.run, worktree);
  if (onBranch !== input.branch) return refuse(`${worktree} is not on ${input.branch}`);
  if ((await worktreeChanges(deps.run, worktree)).length > 0) {
    return refuse(`${worktree} has uncommitted changes`);
  }
  const headSha = await revParse(deps.run, worktree, input.branch);
  if (!headSha) return refuse(`cannot resolve ${input.branch} in ${worktree}`);
  const primary = await primaryOf(deps.run, worktree);
  const url = await remoteUrl(deps.run, worktree, remote);
  if (!primary || !url) return refuse(`cannot read the primary checkout or remote of ${worktree}`);

  const reg = readRegistration(deps.root, repo);
  if (reg && reg.primary !== primary) {
    return refuse(
      `${repo} is registered to ${reg.primary}, not ${primary}: another checkout already ships under that name`,
    );
  }
  if (reg && reg.remoteUrl !== url)
    return refuse(`${repo} is registered to the remote ${reg.remoteUrl}, not ${url}`);

  const sameBranch = openJobs(deps.root).filter(
    (job) => job.repo === repo && job.branch === input.branch,
  );
  // A job stopped on its CHALLENGED review is replaced by the fix the agent submits.
  const challenged = sameBranch.filter(isParkedOnChallenge);
  if (sameBranch.length > challenged.length) {
    return refuse(`${repo} ${input.branch} is already queued or running`);
  }
  const baseSha = await revParse(deps.run, worktree, `${remote}/${baseBranch}`);
  const baseRef = baseSha ?? baseBranch;
  const decl = baseSha ? await baseDeclaration(deps, worktree, baseSha) : null;
  const declWhy = decl ? junkAllowProblem(decl, `${remote}/${baseBranch}`) : null;
  if (declWhy) return refuse(declWhy);
  const stacked = await stackedOn(deps, worktree, input.branch, repo, baseRef);
  if (stacked) {
    return refuse(
      `${input.branch} carries the unmerged commits of ${stacked}: stacked branches do not ship; ship that one first`,
    );
  }
  if (input.body !== undefined && !input.autoDeps) {
    const premiseWhy = premiseProblem(deps.root, repo, input.branch, input.body);
    if (premiseWhy) return refuse(premiseWhy);
  }
  return {
    ok: true,
    value: {
      repo,
      primary,
      worktree,
      remote,
      remoteUrl: url,
      baseBranch,
      baseSha: baseSha ?? "",
      headSha,
      decl,
      challenged,
    },
  };
}

/** The base's declaration, as the job reads it; null when the base has none. */
async function baseDeclaration(
  deps: ShipQueueDeps,
  worktree: string,
  baseSha: string,
): Promise<ShipDeclaration | null> {
  const conf = await readShipConfAtCommit(deps.run, worktree, baseSha);
  if (conf === null) return null;
  const playbook = (await gitOut(deps.run, worktree, ["show", `${baseSha}:playbook.json`])) ?? "";
  return parseShipDeclaration(conf.text, playbook, conf.file);
}

export async function submitJob(deps: ShipQueueDeps, input: SubmitInput): Promise<SubmitResult> {
  const refuse = (reason: string): SubmitResult => ({ ok: false, reason });
  const checked = await checkSubmission(deps, input);
  if (!checked.ok) return checked;
  const { repo, primary, worktree, remote, baseBranch, headSha, decl, challenged } = checked.value;
  let review: ReviewLog | null = null;
  if (input.resolvedReview) {
    review = input.resolvedReview;
  } else if (input.review) {
    const headTime =
      (await gitOut(deps.run, worktree, ["show", "-s", "--format=%cI", headSha])) ?? "";
    const found = findReviewLog({
      review: input.review,
      bodyText: input.body,
      bodyPath: input.review.bodyPath,
      submitterThread: input.identity.thread,
      t3Home: input.review.t3Home,
      repo,
      branch: input.branch,
      worktree,
      head: headSha,
      headTime,
    });
    if (!found.ok) return refuse(found.why);
    review = found.value;
  }

  for (const job of challenged) {
    if (!supersedeChallengedJob(deps, job)) {
      return refuse(`${repo} ${input.branch} is already queued or running`);
    }
  }
  const warnings: string[] = [];
  if (!input.identity.session?.trim() && !input.identity.thread?.trim()) {
    warnings.push(
      "the PR carries no agent stamp: no agent session or thread is known for this submit",
    );
  }
  writeRegistration(deps.root, repo, { primary, remoteUrl: checked.value.remoteUrl });
  const slug = decl?.ghRepo || repo;
  const visibility =
    (await deps.forge.repoVisibility?.({ cwd: worktree, repo: slug })) ?? "unknown";
  const audience =
    isPrivateVisibility(visibility) && !isPrivateRepoHygieneEnforced(slug, deps.hygienePolicy)
      ? "private"
      : "public";
  const stampedBody = stampBody(input.body, input.identity, audience);
  const reviewFields: JobReviewFields = review ? reviewJobFields(review) : {};
  const created = withVersionsLock(
    deps.root,
    { self: deps.self, isAlive: deps.isProcessAlive },
    () => {
      const pinnedVersion = deps.workerVersion ?? readCurrentWorkerVersion(deps.root);
      return createJob(
        deps.root,
        {
          repo,
          primary,
          worktree,
          branch: input.branch,
          base_branch: baseBranch,
          remote,
          title: input.title.trim(),
          head_sha: headSha,
          ...(decl && (decl.postMerge.trim() || hasAnyDeployTarget(declaredDeployTargets(decl)))
            ? { has_post_merge: true }
            : {}),
          ...(input.identity.thread?.trim() ? { thread_id: input.identity.thread.trim() } : {}),
          ...(input.originEnvironmentId?.trim()
            ? { origin_environment_id: input.originEnvironmentId.trim() }
            : {}),
          ...(input.originSessionId?.trim()
            ? { origin_session_id: input.originSessionId.trim() }
            : {}),
          ...reviewFields,
          ...(pinnedVersion
            ? { worker_version: pinnedVersion.version, worker_entry: pinnedVersion.entryPath }
            : {}),
          ...(input.autoDeps ? { auto_deps: true } : {}),
        },
        stampedBody,
        deps.clock,
      );
    },
  );
  if (!created.acquired) {
    return refuse("queue versions lock is held by another live process; retry submit");
  }
  const { id, record } = created.value;
  if (review) storeReviewLog(deps.root, id, review);
  mark(
    deps.root,
    id,
    `QUEUED job=${id} branch=${input.branch} worktree=${worktree} at=${record.submitted_at}`,
  );
  return { ok: true, id, record, warnings };
}
