// oxlint-disable effecttsgo/node-builtin-import -- Controller-side git bundle import, detached preflight, safe supersede, ancestry protection, and bounded remote worktree sweep.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { PEER_LINK_SHIP_QUEUE_MAX_BUNDLE_BYTES } from "@t3tools/contracts/peerLink";
import { isParkedOnChallenge } from "@t3tools/ship-queue/challengeGate";
import { watcherBlock } from "@t3tools/ship-queue/cli";
import {
  git,
  gitOut,
  isAncestor,
  resolveBaseBranch,
  revParse,
  worktreeChanges,
} from "@t3tools/ship-queue/gitQueries";
import {
  hasRemoteBranchTip,
  jobLogPath,
  recordRemoteBranchTip,
  repoKey,
} from "@t3tools/ship-queue/jobStore";
import { bodyProblem, premiseProblem, submitJob } from "@t3tools/ship-queue/submit";
import type { ShipQueueDeps } from "@t3tools/ship-queue/types";

import type { RemoteJobBindInput } from "../devtools/GuardJobBindings.ts";
import {
  formatUnboundRemoteWarning,
  isValidRemoteSubmitThreadId,
} from "./PeerShipQueueSpokeReceiver.ts";
import {
  canonicalPath,
  findOpenJobsForBranchBounded,
  resolveRegisteredPrimaryForSlug,
  runDetachedChecks,
  sweepStaleRemoteWorktrees,
  validateGitBranchName,
} from "./PeerShipQueuePreflight.ts";

const MAX_REVIEW_BYTES = 256 * 1024;
const MAX_TITLE_CHARS = 300;
const SAFE_REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SAFE_THREAD_ID_RE = /^[A-Za-z0-9%:_.-]{1,256}$/;
const SAFE_SHA_RE = /^[0-9a-f]{40}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

export interface PeerShipQueueJsonResult {
  readonly httpStatus: number;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly jobId?: string | undefined;
}

export interface PeerShipQueueSubmitPayload {
  readonly repo: string;
  readonly branch: string;
  readonly baseBranch?: string | undefined;
  readonly headSha: string;
  readonly title: string;
  readonly body: string;
  readonly review: {
    readonly source: "file" | "thread" | "body";
    readonly log: string;
    readonly threadId?: string | undefined;
  };
  readonly session?: string | undefined;
  readonly threadId?: string | undefined;
  readonly originEnvironmentId: string;
  readonly originSessionId?: string | undefined;
  readonly noStart: boolean;
  readonly skipPreflight: boolean;
  readonly bundleBase64: string;
}

function cleanText(raw: string | undefined, maxLen: number): string {
  if (!raw) return "";
  return raw
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function isSafeRepoSlug(slug: string): boolean {
  if (!SAFE_REPO_SLUG_RE.test(slug)) return false;
  const [owner, name] = slug.split("/");
  return Boolean(
    owner && name && !owner.includes("..") && !name.includes("..") && !owner.startsWith("-"),
  );
}

function decodeStrictBase64(raw: string): Buffer | null {
  if (!raw || raw.length % 4 !== 0 || !BASE64_RE.test(raw)) return null;
  const buf = Buffer.from(raw, "base64");
  return buf.byteLength > 0 ? buf : null;
}

function isStrictlyInside(candidate: string, rootDir: string): boolean {
  const rel = NodePath.relative(canonicalPath(rootDir), canonicalPath(candidate));
  return Boolean(rel) && !rel.startsWith("..") && !NodePath.isAbsolute(rel);
}

function parseWorktreeBranches(porcelain: string): ReadonlyArray<{
  readonly worktree: string;
  readonly branchRef: string;
}> {
  const out: Array<{ worktree: string; branchRef: string }> = [];
  let worktree = "";
  let branchRef = "";
  const flush = () => {
    if (worktree && branchRef) out.push({ worktree, branchRef });
    worktree = "";
    branchRef = "";
  };
  for (const rawLine of porcelain.split(/\r?\n/)) {
    if (!rawLine.trim()) {
      flush();
      continue;
    }
    if (rawLine.startsWith("worktree ")) worktree = rawLine.slice("worktree ".length).trim();
    else if (rawLine.startsWith("branch ")) branchRef = rawLine.slice("branch ".length).trim();
  }
  flush();
  return out;
}

export async function handlePeerSubmit(input: {
  readonly root: string;
  readonly deps: ShipQueueDeps;
  readonly payload: PeerShipQueueSubmitPayload;
  readonly startWorker: (root: string, jobId?: string) => string;
  readonly withBranchLock: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
  readonly withRepoLock: <T>(repo: string, fn: () => Promise<T>) => Promise<T>;
  readonly inFlightWorktrees: Set<string>;
  readonly bindRemoteJob?:
    | ((input: RemoteJobBindInput) => { readonly ok: boolean; readonly error?: string })
    | undefined;
}): Promise<PeerShipQueueJsonResult> {
  const { root, deps, payload, startWorker, withBranchLock, withRepoLock, inFlightWorktrees } =
    input;
  const refuse = (reason: string, httpStatus = 200): PeerShipQueueJsonResult => ({
    httpStatus,
    exitCode: 1,
    stdout: "",
    stderr: `ship-queue: refused: ${reason}\n`,
  });

  const repo = payload.repo.trim().toLowerCase();
  if (!isSafeRepoSlug(repo)) return refuse("invalid repository slug", 400);
  if (!SAFE_SHA_RE.test(payload.headSha)) {
    return refuse("invalid headSha (expected 40-char lowercase hex)", 400);
  }
  if (
    !payload.title.trim() ||
    payload.title.length > MAX_TITLE_CHARS ||
    CTRL_CHAR_RE.test(payload.title)
  ) {
    return refuse("invalid or empty title", 400);
  }
  const originEnvironmentId = cleanText(payload.originEnvironmentId, 128);
  if (!originEnvironmentId) return refuse("missing authenticated origin environment", 400);
  const bodyWhy = bodyProblem(payload.body);
  if (bodyWhy) return refuse(bodyWhy, 400);
  const reviewBytes = Buffer.byteLength(payload.review.log, "utf8");
  if (
    !payload.review.log.trim() ||
    reviewBytes > MAX_REVIEW_BYTES ||
    (payload.review.source !== "file" &&
      payload.review.source !== "thread" &&
      payload.review.source !== "body")
  ) {
    return refuse("invalid adversarial review log", 400);
  }
  if (payload.review.threadId && !SAFE_THREAD_ID_RE.test(payload.review.threadId)) {
    return refuse("invalid review thread id", 400);
  }
  if (payload.threadId && !isValidRemoteSubmitThreadId(payload.threadId, SAFE_THREAD_ID_RE)) {
    return refuse("invalid submit thread id", 400);
  }
  const bundleBytes = decodeStrictBase64(payload.bundleBase64);
  if (!bundleBytes) return refuse("invalid git bundle payload", 400);
  if (bundleBytes.byteLength > PEER_LINK_SHIP_QUEUE_MAX_BUNDLE_BYTES) {
    return refuse("git bundle exceeds maximum allowed size", 413);
  }

  const primary = await resolveRegisteredPrimaryForSlug(root, deps, repo);
  if (!primary) return refuse(`repository ${repo} is not registered on this controller`, 404);
  const branch = payload.branch.trim();
  if (!(await validateGitBranchName(deps, primary, branch))) {
    return refuse(`invalid branch name '${branch}'`, 400);
  }
  const baseBranch = payload.baseBranch?.trim()
    ? payload.baseBranch.trim()
    : await resolveBaseBranch(deps.run, primary, "origin");
  if (
    baseBranch.startsWith("-") ||
    baseBranch.includes("..") ||
    CTRL_CHAR_RE.test(baseBranch) ||
    (await git(deps.run, primary, ["check-ref-format", "--branch", baseBranch])).exitCode !== 0
  ) {
    return refuse(`invalid base branch '${baseBranch}'`, 400);
  }
  if (branch === baseBranch) {
    return refuse(`a job is one branch on its own worktree, never ${branch}`, 400);
  }

  return withBranchLock(`${repo}\0${branch}`, async () => {
    const openCheck = findOpenJobsForBranchBounded(root, repo, branch);
    if (!openCheck.ok) return refuse(openCheck.reason);
    const openSameBranch = openCheck.jobs;
    const challenged = openSameBranch.filter(isParkedOnChallenge);
    if (openSameBranch.length > challenged.length) {
      return refuse(`${repo} ${branch} is already queued or running`);
    }
    const premiseWhy = premiseProblem(root, repo, branch, payload.body);
    if (premiseWhy) return refuse(premiseWhy);

    const repoDirPath = NodePath.join(root, "repos", repoKey(repo));
    const bundlesDir = NodePath.join(repoDirPath, "remote-bundles");
    const rawWorktreesDir = NodePath.join(repoDirPath, "remote-worktrees");
    NodeFS.mkdirSync(bundlesDir, { recursive: true, mode: 0o700 });
    NodeFS.mkdirSync(rawWorktreesDir, { recursive: true, mode: 0o700 });
    // Canonicalize after mkdirSync so symlinked queue roots match the sweep's realpathSync comparisons.
    const worktreesDir = canonicalPath(rawWorktreesDir);

    const nonce = NodeCrypto.randomBytes(6).toString("hex");
    const bundlePath = NodePath.join(bundlesDir, `${nonce}.bundle`);
    const tempRef = `refs/remotes/peer-bundle/${nonce}`;
    const safeBranch = branch.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 64);
    const preflightWt = NodePath.join(worktreesDir, `preflight-${nonce}`);
    const wtPath = NodePath.join(worktreesDir, `${safeBranch}-${nonce}`);
    const preflightCanon = canonicalPath(preflightWt);
    const wtCanon = canonicalPath(wtPath);
    let createdPreflight = false;
    let createdWorktree = false;
    let detachedExistingHolder: string | null = null;
    let keepWorktree = false;
    let prevBranchSha: string | null = null;
    const branchRef = `refs/heads/${branch}`;

    // Reserve both candidate paths and sweep under the repo lock so concurrent submits on other
    // branches can never delete an in-flight worktree before submitJob writes its job record.
    await withRepoLock(repo, async () => {
      inFlightWorktrees.add(preflightCanon);
      inFlightWorktrees.add(wtCanon);
      await sweepStaleRemoteWorktrees(root, deps, primary, worktreesDir, inFlightWorktrees);
    });

    NodeFS.writeFileSync(bundlePath, bundleBytes, { mode: 0o600 });
    try {
      // `git bundle verify` executes no hooks, so skip `-c core.hooksPath=/dev/null` for compatibility with older host-guards.
      const verifyBundle = () =>
        deps.run({
          command: "git",
          args: ["bundle", "verify", bundlePath],
          cwd: primary,
          env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        });
      let verified = await verifyBundle();
      const missingPrereq = (output: string) =>
        /lacks (?:this|these) prerequisite|missing.*prerequisite|requires (?:this|these) (?:\d+ )?refs?|cannot verify.*thin/i.test(
          output,
        );
      if (verified.exitCode !== 0 && missingPrereq(`${verified.stderr}\n${verified.stdout}`)) {
        await git(deps.run, primary, ["fetch", "-q", "origin"]);
        verified = await verifyBundle();
      }
      if (verified.exitCode !== 0) {
        const combined = `${verified.stderr}\n${verified.stdout}`;
        const detail = (verified.stderr || verified.stdout).trim().split("\n").at(-1) ?? "";
        if (missingPrereq(combined)) {
          return refuse(
            `controller is missing prerequisite commits for ${branch}; fetch/rebase onto origin/${baseBranch} and resubmit${detail ? ` (${detail})` : ""}`,
          );
        }
        return refuse(
          `could not verify git bundle for ${branch}: ${detail || `exit ${verified.exitCode}`}`,
        );
      }

      const fetched = await git(deps.run, primary, [
        "fetch",
        "--no-tags",
        bundlePath,
        `refs/heads/${branch}:${tempRef}`,
      ]);
      if (fetched.exitCode !== 0) {
        return refuse(
          `could not import branch ${branch} from git bundle: ${fetched.stderr.trim() || `exit ${fetched.exitCode}`}`,
        );
      }
      const fetchedSha = await revParse(deps.run, primary, tempRef);
      if (fetchedSha !== payload.headSha) {
        return refuse(
          `bundle head SHA mismatch for ${branch} (expected ${payload.headSha.slice(0, 12)})`,
        );
      }

      const wtList = (await gitOut(deps.run, primary, ["worktree", "list", "--porcelain"])) ?? "";
      const existingHolder = parseWorktreeBranches(wtList).find(
        (entry) => entry.branchRef === branchRef,
      );
      if (existingHolder && !isStrictlyInside(existingHolder.worktree, worktreesDir)) {
        return refuse(
          `branch ${branch} is already checked out at ${existingHolder.worktree} on controller`,
        );
      }
      const existingBranchSha = await revParse(deps.run, primary, branchRef);
      if (
        existingBranchSha &&
        existingBranchSha !== payload.headSha &&
        !(await isAncestor(deps.run, primary, existingBranchSha, payload.headSha)) &&
        !hasRemoteBranchTip(root, repo, branch, existingBranchSha)
      ) {
        return refuse(
          `branch ${branch} already exists on controller with commits not in ${payload.headSha.slice(0, 12)}`,
        );
      }
      if (existingHolder) {
        // Refuse to detach or delete a worktree holding uncommitted or unreadable edits (LEFT_DIRTY).
        const holderChanges = await worktreeChanges(deps.run, existingHolder.worktree).catch(() => [
          "unreadable",
        ]);
        if (holderChanges.length > 0) {
          return refuse(
            `existing worktree ${existingHolder.worktree} for ${branch} has uncommitted or unreadable changes; refusing to overwrite controller work`,
          );
        }
      }

      const preAdd = await git(deps.run, primary, [
        "worktree",
        "add",
        "--detach",
        preflightWt,
        payload.headSha,
      ]);
      if (preAdd.exitCode !== 0) {
        return refuse(
          `could not prepare preflight worktree for ${branch}: ${preAdd.stderr.trim() || `exit ${preAdd.exitCode}`}`,
        );
      }
      createdPreflight = true;
      const checked = await runDetachedChecks({
        root,
        deps,
        primary,
        repo,
        branch,
        baseBranch,
        headSha: payload.headSha,
        body: payload.body,
        preflightWt,
        bundlesDir,
        nonce,
        challenged,
        skipPreflight: payload.skipPreflight,
      });
      if (!checked.ok) return checked.result;
      let stdout = checked.stdout;
      let stderr = checked.stderr;
      await git(deps.run, primary, ["worktree", "remove", "--force", preflightWt]).catch(() => {});
      NodeFS.rmSync(preflightWt, { recursive: true, force: true });
      await git(deps.run, primary, ["worktree", "prune"]).catch(() => {});
      createdPreflight = false;

      if (existingHolder) {
        // Detach rather than removing so a later submitJob failure can restore the CHALLENGED job's worktree.
        const detached = await git(deps.run, existingHolder.worktree, ["checkout", "--detach"]);
        if (detached.exitCode !== 0) {
          return refuse(
            `could not detach existing worktree for ${branch}: ${detached.stderr.trim() || `exit ${detached.exitCode}`}`,
          );
        }
        detachedExistingHolder = existingHolder.worktree;
      }

      prevBranchSha = await revParse(deps.run, primary, branchRef);
      const added = await git(deps.run, primary, [
        "worktree",
        "add",
        "-B",
        branch,
        wtPath,
        payload.headSha,
      ]);
      if (added.exitCode !== 0) {
        return refuse(
          `could not prepare controller worktree for ${branch}: ${added.stderr.trim() || `exit ${added.exitCode}`}`,
        );
      }
      createdWorktree = true;

      const res = await submitJob(deps, {
        worktree: wtPath,
        branch,
        title: payload.title,
        body: payload.body,
        identity: {
          session: cleanText(payload.session, 128) || undefined,
          thread: cleanText(payload.threadId, 128) || undefined,
        },
        resolvedReview: {
          source: payload.review.source,
          log: payload.review.log,
          ...(payload.review.threadId ? { threadId: payload.review.threadId } : {}),
        },
        originEnvironmentId,
        ...(payload.originSessionId?.trim()
          ? { originSessionId: payload.originSessionId.trim() }
          : {}),
      });
      if (!res.ok) return refuse(res.reason);
      keepWorktree = true;
      const verifiedThreadId = res.record.thread_id?.trim() ?? "";
      const hasVerifiedThread = Boolean(verifiedThreadId);
      let remoteBound = false;
      let bindError: string | undefined;
      if (hasVerifiedThread && payload.originSessionId?.trim() && input.bindRemoteJob) {
        const bindRes = input.bindRemoteJob({
          jobId: res.id,
          threadId: verifiedThreadId,
          originEnvironmentId,
          originSessionId: payload.originSessionId.trim(),
          worktree: wtPath,
          branch,
        });
        remoteBound = bindRes.ok;
        if (!bindRes.ok) bindError = bindRes.error;
      }
      recordRemoteBranchTip(root, repo, branch, payload.headSha);
      if (detachedExistingHolder) {
        const postChanges = await worktreeChanges(deps.run, detachedExistingHolder).catch(() => [
          "unreadable",
        ]);
        if (postChanges.length > 0) {
          stderr += `ship-queue: warning: kept existing worktree ${detachedExistingHolder} because it has uncommitted or unreadable changes\n`;
        } else {
          await git(deps.run, primary, [
            "worktree",
            "remove",
            "--force",
            detachedExistingHolder,
          ]).catch(() => {});
          NodeFS.rmSync(detachedExistingHolder, { recursive: true, force: true });
          await git(deps.run, primary, ["worktree", "prune"]).catch(() => {});
        }
        detachedExistingHolder = null;
      }
      for (const warning of res.warnings) stderr += `ship-queue: warning: ${warning}\n`;
      if (!remoteBound) stderr += formatUnboundRemoteWarning(hasVerifiedThread, bindError);
      stdout += `job=${res.id} log=${jobLogPath(root, res.id)}\n${watcherBlock(res.id, hasVerifiedThread, { remote: true, boundRemote: remoteBound })}\n`;
      if (!payload.noStart) stdout += `${startWorker(root, res.id)}\n`;
      return { httpStatus: 200, exitCode: 0, stdout, stderr, jobId: res.id };
    } finally {
      NodeFS.rmSync(bundlePath, { force: true });
      await git(deps.run, primary, ["update-ref", "-d", tempRef]).catch(() => {});
      if (createdPreflight) {
        await git(deps.run, primary, ["worktree", "remove", "--force", preflightWt]).catch(
          () => {},
        );
        NodeFS.rmSync(preflightWt, { recursive: true, force: true });
        await git(deps.run, primary, ["worktree", "prune"]).catch(() => {});
      }
      if (createdWorktree && !keepWorktree) {
        await git(deps.run, primary, ["worktree", "remove", "--force", wtPath]).catch(() => {});
        NodeFS.rmSync(wtPath, { recursive: true, force: true });
        await git(deps.run, primary, ["worktree", "prune"]).catch(() => {});
        if (prevBranchSha) {
          await git(deps.run, primary, [
            "update-ref",
            branchRef,
            prevBranchSha,
            payload.headSha,
          ]).catch(() => {});
        } else {
          await git(deps.run, primary, ["update-ref", "-d", branchRef, payload.headSha]).catch(
            () => {},
          );
        }
      }
      if (detachedExistingHolder && !keepWorktree) {
        await git(deps.run, detachedExistingHolder, ["checkout", branch]).catch(() => {});
      }
      await withRepoLock(repo, async () => {
        inFlightWorktrees.delete(preflightCanon);
        inFlightWorktrees.delete(wtCanon);
      });
    }
  });
}
