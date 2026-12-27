// oxlint-disable effecttsgo/node-builtin-import -- Forwards ship-queue submit/status/watch/cancel/resume/deploy to a configured PeerLink controller via the local T3 server socket (no SSH).
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { inspectConfiguredControllerPeer } from "@t3tools/guard-protocol/ship-queue-controller-state";
import {
  forwardShipQueueCommand,
  probeShipQueueForward,
  SHIP_QUEUE_FORWARD_MAX_BUNDLE_BYTES,
  SHIP_QUEUE_FORWARD_PROTOCOL_VERSION,
  SHIP_QUEUE_FORWARD_SHORT_TIMEOUT_MS,
  type ShipQueueForwardRequest,
} from "@t3tools/guard-protocol/ship-queue-forward";

import type { CliIo, CliOptions } from "./cli.ts";
import { DEPLOY_USAGE, parseDeployArgs } from "./deployCli.ts";
import {
  currentBranch,
  gitOut,
  resolveBaseBranch,
  resolveRepoSlug,
  revParse,
  worktreeChanges,
} from "./gitQueries.ts";
import { isJobId } from "./jobStore.ts";
import { parseSubmitAndPreflightFlags, stageAndCommitWorktree } from "./preflightChecks.ts";
import { bodyProblem } from "./submit.ts";
import { findReviewLog } from "./submitReview.ts";
import type { ShipQueueDeps } from "./types.ts";

const SUBMIT_USAGE =
  "usage: submit [--review REVIEWFILE] [--review-thread THREAD_ID] [--commit MSG] [--add PATH]... [--skip-preflight] [--no-start] WORKTREE BRANCH TITLE BODYFILE";

function forwardOpts(io: CliIo, options: CliOptions) {
  return {
    socketPath: options.forwardSocketPath,
    env: io.env,
    allowTestOverride: options.allowForwardTestOverride,
    signal: options.signal,
  };
}

function handleUnavailable(
  io: CliIo,
  options: CliOptions,
  reason: "unavailable" | "probe_timeout",
): number | null {
  const configured = inspectConfiguredControllerPeer(io.env, {
    allowTestOverride: options.allowForwardTestOverride,
    t3StateDir: options.t3StateDir,
  });
  if (configured.kind === "unconfigured") return null;
  if (configured.kind === "error") {
    io.stderr(
      `ship-queue: local T3 Code server is ${reason === "probe_timeout" ? "unresponsive" : "unreachable"} and controller configuration cannot be verified (${configured.message}); refusing to fall back locally\n`,
    );
    return 1;
  }
  const detail =
    reason === "probe_timeout" ? "did not answer the forwarding probe in time" : "is unreachable";
  io.stderr(
    `ship-queue: configured to forward to controller peer ${configured.peerId}, but the local T3 Code server ${detail}. Start or inspect T3 Code and retry.\n`,
  );
  return 1;
}

/**
 * Resolves whether this invocation should forward to a remote controller (`"remote"`) or run
 * locally (`"local"`), or returns a fail-closed exit code when a controller is configured (or
 * settings are unreadable) and the local T3 server is unreachable or timed out.
 */
async function resolveForwardMode(
  io: CliIo,
  options: CliOptions,
): Promise<"remote" | "local" | number> {
  const res = await probeShipQueueForward(forwardOpts(io, options));
  if (res.kind === "remote") return "remote";
  if (res.kind === "local") return "local";
  if (res.kind === "forwarded") return res.exitCode;
  const unavailableKind = res.kind === "probe_timeout" ? "probe_timeout" : "unavailable";
  return handleUnavailable(io, options, unavailableKind) ?? "local";
}

/**
 * Attempts to forward a direct request (`status`, `watch`, `cancel`, `resume`). Returns an exit
 * code when handled remotely (or failed closed), or `null` to fall through to local execution.
 */
export async function tryForwardDirectCommand(
  request: ShipQueueForwardRequest,
  io: CliIo,
  options: CliOptions,
): Promise<number | null> {
  const mode = await resolveForwardMode(io, options);
  if (mode === "local") return null;
  if (typeof mode === "number") return mode;
  const timeoutMs =
    request.op === "status" || request.op === "cancel"
      ? SHIP_QUEUE_FORWARD_SHORT_TIMEOUT_MS
      : undefined;
  const res = await forwardShipQueueCommand(
    request,
    { stdout: io.stdout, stderr: io.stderr },
    { ...forwardOpts(io, options), ...(timeoutMs ? { timeoutMs } : {}) },
  );
  if (res.kind === "forwarded") return res.exitCode;
  if (res.kind === "local" || res.kind === "remote") return null;
  io.stderr(
    "ship-queue: local T3 Code server became unavailable before command completed; refusing to fall back locally\n",
  );
  return 1;
}

async function createBranchBundleBase64(input: {
  readonly deps: ShipQueueDeps;
  readonly worktree: string;
  readonly branch: string;
  readonly baseBranch: string;
}): Promise<
  | { readonly ok: true; readonly bundleBase64: string }
  | { readonly ok: false; readonly reason: string }
> {
  const { deps, worktree, branch, baseBranch } = input;
  const baseSha = await revParse(deps.run, worktree, `origin/${baseBranch}`);
  const mergeBase = baseSha
    ? await gitOut(deps.run, worktree, ["merge-base", baseSha, branch])
    : null;
  if (mergeBase) {
    const aheadRaw = await gitOut(deps.run, worktree, [
      "rev-list",
      "--count",
      `${mergeBase}..${branch}`,
    ]);
    if (aheadRaw === "0") {
      return { ok: false, reason: `branch ${branch} has no commits ahead of origin/${baseBranch}` };
    }
  }
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ship-queue-bundle-"));
  try {
    NodeFS.chmodSync(tmpDir, 0o700);
    const bundlePath = NodePath.join(tmpDir, "branch.bundle");
    const bundleArgs = [
      "bundle",
      "create",
      bundlePath,
      ...(mergeBase ? [`^${mergeBase}`] : []),
      `refs/heads/${branch}`,
    ];
    // `git bundle create` executes no hooks, so avoid `-c core.hooksPath=/dev/null` for compatibility with older host-guards.
    const created = await deps.run({
      command: "git",
      args: bundleArgs,
      cwd: worktree,
      env: { GIT_TERMINAL_PROMPT: "0" },
    });
    if (created.exitCode !== 0) {
      return {
        ok: false,
        reason: `could not create git bundle for ${branch}: ${created.stderr.trim() || created.stdout.trim() || `exit ${created.exitCode}`}`,
      };
    }
    const stat = NodeFS.statSync(bundlePath);
    if (stat.size <= 0) {
      return { ok: false, reason: `created empty git bundle for ${branch}` };
    }
    if (stat.size > SHIP_QUEUE_FORWARD_MAX_BUNDLE_BYTES) {
      const mib = (stat.size / (1024 * 1024)).toFixed(1);
      const maxMib = (SHIP_QUEUE_FORWARD_MAX_BUNDLE_BYTES / (1024 * 1024)).toFixed(0);
      return {
        ok: false,
        reason: `git bundle for ${branch} is ${mib} MiB, exceeding the ${maxMib} MiB PeerLink forwarding limit`,
      };
    }
    return {
      ok: true,
      bundleBase64: NodeFS.readFileSync(bundlePath).toString("base64"),
    };
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Checks whether `submit` should forward to a configured controller peer. Returns an exit code
 * when forwarded or failed closed, or `null` when this host should run `runSubmitCli` locally.
 */
export async function maybeForwardSubmit(input: {
  readonly rest: ReadonlyArray<string>;
  readonly usage: string;
  readonly deps: ShipQueueDeps;
  readonly io: CliIo;
  readonly options: CliOptions;
  readonly identifyThread: () => Promise<string>;
}): Promise<number | null> {
  const { rest, usage, deps, io, options, identifyThread } = input;
  const mode = await resolveForwardMode(io, options);
  if (mode === "local") return null;
  if (typeof mode === "number") return mode;

  const parsed = parseSubmitAndPreflightFlags(rest, { usage: SUBMIT_USAGE, verb: "submit" });
  if (!parsed.ok) {
    io.stderr(`ship-queue: refused: ${parsed.reason}\n`);
    return 64;
  }
  if (parsed.rest.length !== 4) {
    io.stderr(usage);
    return 64;
  }
  const [worktree, branch, title, bodyFile] = parsed.rest as [string, string, string, string];
  if (!worktree || !branch || !bodyFile) {
    io.stderr(usage);
    return 64;
  }
  const resolvedWorktree = NodePath.resolve(io.cwd, worktree);
  const resolvedBodyPath = NodePath.resolve(io.cwd, bodyFile);
  let body: string;
  try {
    body = NodeFS.readFileSync(resolvedBodyPath, "utf8");
  } catch {
    io.stderr(`ship-queue: refused: body file not readable: ${bodyFile}\n`);
    return 1;
  }
  if (!title.trim()) {
    io.stderr("ship-queue: refused: title is empty\n");
    return 1;
  }
  const bodyWhy = bodyProblem(body);
  if (bodyWhy) {
    io.stderr(`ship-queue: refused: ${bodyWhy}\n`);
    return 1;
  }
  const resolvedReviewFile = parsed.flags.review.file
    ? NodePath.resolve(io.cwd, parsed.flags.review.file)
    : undefined;
  if (resolvedReviewFile) {
    try {
      NodeFS.accessSync(resolvedReviewFile, NodeFS.constants.R_OK);
    } catch {
      io.stderr(`ship-queue: refused: review file not readable: ${parsed.flags.review.file}\n`);
      return 1;
    }
  }
  const dotGit = NodePath.join(resolvedWorktree, ".git");
  if (!NodeFS.existsSync(dotGit)) {
    io.stderr(`ship-queue: refused: not a git checkout: ${resolvedWorktree}\n`);
    return 1;
  }
  if (!NodeFS.statSync(dotGit).isFile()) {
    io.stderr(
      `ship-queue: refused: ${resolvedWorktree} is a primary checkout, not a worktree: ship from your own worktree on its own branch\n`,
    );
    return 1;
  }
  if (parsed.flags.commitMessage) {
    const committed = await stageAndCommitWorktree(
      deps.run,
      resolvedWorktree,
      parsed.flags.commitMessage,
      parsed.flags.addPaths,
      branch,
    );
    if (!committed.ok) {
      io.stderr(`ship-queue: refused: ${committed.reason}\n`);
      return 1;
    }
    if (committed.committed && committed.sha) {
      io.stdout(`committed ${branch} ${committed.sha.slice(0, 12)}\n`);
    }
  }
  const repo = await resolveRepoSlug(deps.run, resolvedWorktree, "origin");
  if (!repo) {
    io.stderr(
      `ship-queue: refused: cannot resolve the repository from remote 'origin' of ${resolvedWorktree}\n`,
    );
    return 1;
  }
  const baseBranch = await resolveBaseBranch(deps.run, resolvedWorktree, "origin");
  if ([baseBranch, "main", "master"].includes(branch)) {
    io.stderr(`ship-queue: refused: a job is one branch on its own worktree, never ${branch}\n`);
    return 1;
  }
  const onBranch = await currentBranch(deps.run, resolvedWorktree);
  if (onBranch !== branch) {
    io.stderr(`ship-queue: refused: ${resolvedWorktree} is not on ${branch}\n`);
    return 1;
  }
  if ((await worktreeChanges(deps.run, resolvedWorktree)).length > 0) {
    io.stderr(`ship-queue: refused: ${resolvedWorktree} has uncommitted changes\n`);
    return 1;
  }
  const headSha = await revParse(deps.run, resolvedWorktree, branch);
  if (!headSha) {
    io.stderr(`ship-queue: refused: cannot resolve ${branch} in ${resolvedWorktree}\n`);
    return 1;
  }
  const thread = await identifyThread();
  const headTime =
    (await gitOut(deps.run, resolvedWorktree, ["show", "-s", "--format=%cI", headSha])) ?? "";
  const reviewFound = findReviewLog({
    review: {
      file: resolvedReviewFile,
      thread: parsed.flags.review.thread,
    },
    bodyText: body,
    bodyPath: resolvedBodyPath,
    submitterThread: thread,
    t3Home: io.env.T3CODE_HOME,
    repo,
    branch,
    worktree: resolvedWorktree,
    head: headSha,
    headTime,
  });
  if (!reviewFound.ok) {
    io.stderr(`ship-queue: refused: ${reviewFound.why}\n`);
    return 1;
  }
  const bundled = await createBranchBundleBase64({
    deps,
    worktree: resolvedWorktree,
    branch,
    baseBranch,
  });
  if (!bundled.ok) {
    io.stderr(`ship-queue: refused: ${bundled.reason}\n`);
    return 1;
  }
  const res = await forwardShipQueueCommand(
    {
      v: SHIP_QUEUE_FORWARD_PROTOCOL_VERSION,
      op: "submit",
      repo,
      branch,
      baseBranch,
      headSha,
      title,
      body,
      review: {
        source: reviewFound.value.source,
        log: reviewFound.value.log,
        ...(reviewFound.value.threadId ? { threadId: reviewFound.value.threadId } : {}),
      },
      ...(io.env.SHIP_QUEUE_AGENT_SESSION?.trim()
        ? { session: io.env.SHIP_QUEUE_AGENT_SESSION.trim() }
        : {}),
      noStart: parsed.flags.noStart,
      skipPreflight: parsed.flags.skipPreflight,
      bundleBase64: bundled.bundleBase64,
    },
    { stdout: io.stdout, stderr: io.stderr },
    forwardOpts(io, options),
  );
  if (res.kind === "forwarded") return res.exitCode;
  io.stderr(
    "ship-queue: local T3 Code server became unavailable before submit completed; refusing to fall back locally\n",
  );
  return 1;
}

/**
 * Checks whether `deploy` should forward to a configured controller peer. Returns an exit code
 * when forwarded or failed closed, or `null` when this host should run `runDeploySubcommand` locally.
 */
export async function maybeForwardDeploy(input: {
  readonly rest: ReadonlyArray<string>;
  readonly deps: ShipQueueDeps;
  readonly io: CliIo;
  readonly options: CliOptions;
}): Promise<number | null> {
  const { rest, deps, io, options } = input;
  if (rest.includes("--help") || rest.includes("-h")) return null;
  const mode = await resolveForwardMode(io, options);
  if (mode === "local") return null;
  if (typeof mode === "number") return mode;

  const parsed = parseDeployArgs(rest);
  if (typeof parsed === "string") {
    io.stderr(`ship-queue: ${parsed}\n${DEPLOY_USAGE}`);
    return 1;
  }
  if (parsed.logFile || parsed.approvalFile) {
    io.stderr(
      "ship-queue: --log-file and --approval-file are not supported when forwarding deploy to a remote controller\n",
    );
    return 1;
  }
  let targetWhere = parsed.where;
  const maybeDir = NodePath.resolve(io.cwd, parsed.where);
  if (NodeFS.existsSync(maybeDir) && NodeFS.statSync(maybeDir).isDirectory()) {
    const slug = await resolveRepoSlug(deps.run, maybeDir, "origin");
    if (!slug) {
      io.stderr(
        `ship-queue: cannot resolve repository slug from remote 'origin' of ${maybeDir} for remote deploy\n`,
      );
      return 1;
    }
    targetWhere = slug;
  }
  const res = await forwardShipQueueCommand(
    {
      v: SHIP_QUEUE_FORWARD_PROTOCOL_VERSION,
      op: "deploy",
      where: targetWhere,
      ...(parsed.env ? { env: parsed.env } : {}),
      ...(parsed.expectedSha ? { sha: parsed.expectedSha } : {}),
      ...(parsed.runId ? { runId: parsed.runId } : {}),
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      ...(parsed.actor ? { actor: parsed.actor } : {}),
      json: parsed.json,
    },
    { stdout: io.stdout, stderr: io.stderr },
    forwardOpts(io, options),
  );
  if (res.kind === "forwarded") return res.exitCode;
  io.stderr(
    "ship-queue: local T3 Code server became unavailable before deploy completed; refusing to fall back locally\n",
  );
  return 1;
}

export function buildForwardWatchOrCancel(
  op: "watch" | "cancel",
  jobId: string,
): ShipQueueForwardRequest | null {
  if (!isJobId(jobId)) return null;
  return { v: SHIP_QUEUE_FORWARD_PROTOCOL_VERSION, op, jobId };
}

export function buildForwardResume(
  verb: "resume" | "override",
  jobId: string,
  reason: string,
): ShipQueueForwardRequest | null {
  if (!isJobId(jobId) || !reason.trim()) return null;
  return {
    v: SHIP_QUEUE_FORWARD_PROTOCOL_VERSION,
    op: "resume",
    jobId,
    reason,
    verb,
  };
}
