// oxlint-disable effecttsgo/node-builtin-import -- Controller-side ship-queue execution service for PeerLink-forwarded CLI commands (no SSH).
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  PEER_LINK_SHIP_QUEUE_MAX_BUNDLE_BYTES,
  PEER_LINK_SHIP_QUEUE_MAX_STATUS_RESPONSE_BYTES,
} from "@t3tools/contracts/peerLink";
import {
  isParkedOnChallenge,
  requestChallengeOverride,
  supersedeChallengedJob,
} from "@t3tools/ship-queue/challengeGate";
import {
  defaultDeps,
  resolveQueueRoot,
  runStatus,
  watcherBlock,
  watchJobWithWorker,
  type CliIo,
} from "@t3tools/ship-queue/cli";
import { VALID_DEPLOY_ENVS } from "@t3tools/ship-queue/deployCli";
import { DEPLOY_SHA_RE } from "@t3tools/ship-queue/deployState";
import {
  git,
  gitOut,
  resolveBaseBranch,
  resolveRepoSlug,
  revParse,
} from "@t3tools/ship-queue/gitQueries";
import {
  isEnded,
  isJobId,
  jobLogPath,
  listJobIds,
  readJob,
  readRegistration,
  repoKey,
} from "@t3tools/ship-queue/jobStore";
import { runLocalPreflightGates } from "@t3tools/ship-queue/preflightChecks";
import { discoverRegisteredRepos } from "@t3tools/ship-queue/repoRequirements";
import {
  bodyProblem,
  checkSubmission,
  premiseProblem,
  submitJob,
} from "@t3tools/ship-queue/submit";
import type { JobRecord, ShipQueueDeps } from "@t3tools/ship-queue/types";
import { cancelJob } from "@t3tools/ship-queue/worker";
import { launchDetachedWorker } from "@t3tools/ship-queue/workerLauncher";
import { readCurrentWorkerVersion } from "@t3tools/ship-queue/workerVersion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const MAX_REVIEW_BYTES = 256 * 1024;
const MAX_TITLE_CHARS = 300;
const MAX_REASON_CHARS = 1_000;
const MAX_STATUS_LIMIT = 1_000;
const MAX_STATUS_IDS = 100;
const SAFE_REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SAFE_DEPLOY_WHERE_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?$/;
const SAFE_THREAD_ID_RE = /^[A-Za-z0-9%:_.-]{1,256}$/;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const SAFE_SHA_RE = /^[0-9a-f]{40}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const RESERVED_BRANCHES = new Set(["main", "master", "HEAD"]);

export interface PeerShipQueueJsonResult {
  readonly httpStatus: number;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly jobId?: string | undefined;
}

export type PeerShipQueueStreamEvent =
  | { readonly type: "stdout"; readonly text: string }
  | { readonly type: "stderr"; readonly text: string }
  | { readonly type: "ping" }
  | { readonly type: "exit"; readonly code: number };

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
  readonly senderEnvironmentId?: string | undefined;
  readonly noStart: boolean;
  readonly skipPreflight: boolean;
  readonly bundleBase64: string;
}

export interface PeerShipQueueStatusPayload {
  readonly json: boolean;
  readonly all: boolean;
  readonly limit?: number | undefined;
  readonly ids: ReadonlyArray<string>;
}

export interface PeerShipQueueDeployPayload {
  readonly where: string;
  readonly env?: string | undefined;
  readonly sha?: string | undefined;
  readonly runId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly actor?: string | undefined;
  readonly json: boolean;
}

export interface PeerShipQueueReceiverOptions {
  readonly queueRoot?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly makeDeps?: ((root: string) => ShipQueueDeps) | undefined;
  readonly startWorker?: ((root: string, jobId?: string) => string) | undefined;
  readonly runDeploy?:
    | ((input: {
        readonly root: string;
        readonly primary: string;
        readonly args: ReadonlyArray<string>;
        readonly write: (event: PeerShipQueueStreamEvent) => void;
      }) => Promise<number>)
    | undefined;
  readonly quietMs?: number | undefined;
  readonly waitForChange?:
    | ((root: string, id: string, signal?: AbortSignal) => () => Promise<void>)
    | undefined;
}

export class PeerShipQueueReceiver extends Context.Service<
  PeerShipQueueReceiver,
  {
    readonly submit: (
      input: PeerShipQueueSubmitPayload,
      callerLabel: string,
    ) => Promise<PeerShipQueueJsonResult>;
    readonly status: (input: PeerShipQueueStatusPayload) => Promise<PeerShipQueueJsonResult>;
    readonly cancel: (jobId: string) => Promise<PeerShipQueueJsonResult>;
    readonly watch: (
      jobId: string,
      write: (event: PeerShipQueueStreamEvent) => void,
      signal: AbortSignal,
    ) => Promise<void>;
    readonly resume: (
      input: {
        readonly jobId: string;
        readonly reason: string;
        readonly verb?: "resume" | "override" | undefined;
      },
      write: (event: PeerShipQueueStreamEvent) => void,
      signal: AbortSignal,
    ) => Promise<void>;
    readonly deploy: (
      input: PeerShipQueueDeployPayload,
      callerLabel: string,
      write: (event: PeerShipQueueStreamEvent) => void,
    ) => Promise<void>;
  }
>()("t3/peer/PeerShipQueueReceiver") {}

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

function isSafeDeployWhere(where: string): boolean {
  if (!SAFE_DEPLOY_WHERE_RE.test(where)) return false;
  return where
    .split("/")
    .every((seg) => seg && seg !== "." && seg !== ".." && !seg.startsWith("-"));
}

function decodeStrictBase64(raw: string): Buffer | null {
  if (!raw || raw.length % 4 !== 0 || !BASE64_RE.test(raw)) return null;
  const buf = Buffer.from(raw, "base64");
  return buf.byteLength > 0 ? buf : null;
}

function resolveShipQueueBinary(): string | null {
  const localBin = NodePath.join(NodeOS.homedir(), ".local", "bin", "ship-queue");
  try {
    const st = NodeFS.statSync(localBin);
    if (st.isFile()) {
      NodeFS.accessSync(localBin, NodeFS.constants.X_OK);
      return localBin;
    }
  } catch {
    // Check PATH next.
  }
  for (const dir of (process.env.PATH ?? "").split(NodePath.delimiter)) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, "ship-queue");
    try {
      const st = NodeFS.statSync(candidate);
      if (st.isFile()) {
        NodeFS.accessSync(candidate, NodeConstants.X_OK);
        return candidate;
      }
    } catch {
      // Keep scanning PATH.
    }
  }
  return null;
}

const NodeConstants = NodeFS.constants;

function defaultStartControllerWorker(
  root: string,
  platform: NodeJS.Platform,
  jobId?: string,
): string {
  const staged = readCurrentWorkerVersion(root);
  if (staged?.entryPath) {
    const res = launchDetachedWorker({
      root,
      cliPath: staged.entryPath,
      env: process.env,
      isAlive: defaultDeps(root).isProcessAlive,
      platform,
      ...(jobId ? { jobId } : {}),
    });
    return res.kind === "spawned" ? `worker=${res.via}` : `worker=running pid=${res.pid}`;
  }
  const bin = resolveShipQueueBinary();
  if (!bin) return "worker=unavailable";
  try {
    const child = NodeChildProcess.spawn(bin, ["work"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, SHIP_QUEUE_ROOT: root },
    });
    child.unref();
    return "worker=detached";
  } catch {
    return "worker=unavailable";
  }
}

function defaultRunDeploy(input: {
  readonly root: string;
  readonly primary: string;
  readonly args: ReadonlyArray<string>;
  readonly write: (event: PeerShipQueueStreamEvent) => void;
}): Promise<number> {
  const bin = resolveShipQueueBinary();
  if (!bin) {
    input.write({
      type: "stderr",
      text: "ship-queue: ship-queue binary is not installed on controller\n",
    });
    return Promise.resolve(127);
  }
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(bin, ["deploy", input.primary, ...input.args], {
      cwd: input.primary,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env: { ...process.env, SHIP_QUEUE_ROOT: input.root },
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (chunk) input.write({ type: "stdout", text: chunk });
    });
    child.stderr.on("data", (chunk: string) => {
      if (chunk) input.write({ type: "stderr", text: chunk });
    });
    child.once("error", (err) => {
      input.write({ type: "stderr", text: `ship-queue: failed to start deploy: ${err.message}\n` });
      resolve(127);
    });
    child.once("close", (code, signal) => {
      resolve(code ?? (signal ? 128 : 1));
    });
  });
}

function canonicalPath(filePath: string): string {
  try {
    return NodeFS.realpathSync(filePath);
  } catch {
    return NodePath.resolve(filePath);
  }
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

function findOpenJobsForBranch(root: string, repo: string, branch: string): JobRecord[] {
  const slugLower = repo.toLowerCase();
  return listJobIds(root, { open: true })
    .map((id) => readJob(root, id))
    .filter(
      (job): job is JobRecord =>
        job !== null &&
        !isEnded(job) &&
        job.repo.toLowerCase() === slugLower &&
        job.branch === branch,
    );
}

async function resolveRegisteredPrimaryForSlug(
  root: string,
  deps: ShipQueueDeps,
  repoSlug: string,
): Promise<string | null> {
  const target = repoSlug.toLowerCase();
  const direct = readRegistration(root, target);
  if (direct?.primary && NodeFS.existsSync(direct.primary)) {
    const slug = await resolveRepoSlug(deps.run, direct.primary, "origin");
    if (slug?.toLowerCase() === target) return direct.primary;
  }
  const wantedKey = repoKey(target).toLowerCase();
  for (const reg of discoverRegisteredRepos(root)) {
    if (reg.repo.toLowerCase() === wantedKey || reg.repo.toLowerCase() === target) {
      const slug = await resolveRepoSlug(deps.run, reg.primary, "origin");
      if (slug?.toLowerCase() === target) return reg.primary;
    }
  }
  for (const reg of discoverRegisteredRepos(root)) {
    const slug = await resolveRepoSlug(deps.run, reg.primary, "origin");
    if (slug?.toLowerCase() === target) return reg.primary;
  }
  return null;
}

async function resolveRegisteredPrimaryForDeploy(
  root: string,
  deps: ShipQueueDeps,
  where: string,
): Promise<string | null> {
  const target = where.toLowerCase();
  const targetKey = repoKey(target).toLowerCase();
  const direct = readRegistration(root, where);
  if (direct?.primary && NodeFS.existsSync(direct.primary)) return direct.primary;
  const registered = discoverRegisteredRepos(root);
  const byKeyOrBase = registered.find(
    (reg) =>
      reg.repo.toLowerCase() === target ||
      reg.repo.toLowerCase() === targetKey ||
      NodePath.basename(reg.primary).toLowerCase() === target,
  );
  if (byKeyOrBase) return byKeyOrBase.primary;
  for (const reg of registered) {
    const slug = await resolveRepoSlug(deps.run, reg.primary, "origin");
    if (!slug) continue;
    if (slug.toLowerCase() === target || slug.split("/").at(-1)?.toLowerCase() === target) {
      return reg.primary;
    }
  }
  return null;
}

async function validateGitBranchName(
  deps: ShipQueueDeps,
  cwd: string,
  branch: string,
): Promise<boolean> {
  if (
    !branch ||
    branch.length > 200 ||
    branch.startsWith("-") ||
    branch.includes("..") ||
    CTRL_CHAR_RE.test(branch) ||
    RESERVED_BRANCHES.has(branch)
  ) {
    return false;
  }
  const checked = await git(deps.run, cwd, ["check-ref-format", "--branch", branch]);
  return checked.exitCode === 0;
}

export function makePeerShipQueueReceiver(
  options: PeerShipQueueReceiverOptions = {},
): PeerShipQueueReceiver["Service"] {
  const root = options.queueRoot ?? resolveQueueRoot(process.env);
  const makeDeps = options.makeDeps ?? ((r: string) => defaultDeps(r));
  const platform = options.platform ?? "linux";
  const startWorker =
    options.startWorker ??
    ((r: string, jobId?: string) => defaultStartControllerWorker(r, platform, jobId));
  const runDeploy = options.runDeploy ?? defaultRunDeploy;
  const branchLocks = new Map<string, Promise<unknown>>();

  const withBranchLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const previous = branchLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = previous.then(() => current);
    branchLocks.set(key, chain);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (branchLocks.get(key) === chain) branchLocks.delete(key);
    }
  };

  const getDeps = () => {
    NodeFS.mkdirSync(root, { recursive: true });
    return makeDeps(root);
  };

  const submit: PeerShipQueueReceiver["Service"]["submit"] = async (input) => {
    const refuse = (reason: string, httpStatus = 200): PeerShipQueueJsonResult => ({
      httpStatus,
      exitCode: 1,
      stdout: "",
      stderr: `ship-queue: refused: ${reason}\n`,
    });

    const repo = input.repo.trim().toLowerCase();
    if (!isSafeRepoSlug(repo)) return refuse("invalid repository slug", 400);
    if (!SAFE_SHA_RE.test(input.headSha))
      return refuse("invalid headSha (expected 40-char lowercase hex)", 400);
    if (
      !input.title.trim() ||
      input.title.length > MAX_TITLE_CHARS ||
      CTRL_CHAR_RE.test(input.title)
    ) {
      return refuse("invalid or empty title", 400);
    }
    const bodyWhy = bodyProblem(input.body);
    if (bodyWhy) return refuse(bodyWhy, 400);
    const reviewBytes = Buffer.byteLength(input.review.log, "utf8");
    if (
      !input.review.log.trim() ||
      reviewBytes > MAX_REVIEW_BYTES ||
      (input.review.source !== "file" &&
        input.review.source !== "thread" &&
        input.review.source !== "body")
    ) {
      return refuse("invalid adversarial review log", 400);
    }
    if (input.review.threadId && !SAFE_THREAD_ID_RE.test(input.review.threadId)) {
      return refuse("invalid review thread id", 400);
    }
    const bundleBytes = decodeStrictBase64(input.bundleBase64);
    if (!bundleBytes) return refuse("invalid git bundle payload", 400);
    if (bundleBytes.byteLength > PEER_LINK_SHIP_QUEUE_MAX_BUNDLE_BYTES) {
      return refuse("git bundle exceeds maximum allowed size", 413);
    }

    const deps = getDeps();
    const primary = await resolveRegisteredPrimaryForSlug(root, deps, repo);
    if (!primary) {
      return refuse(`repository ${repo} is not registered on this controller`, 404);
    }
    const branch = input.branch.trim();
    if (!(await validateGitBranchName(deps, primary, branch))) {
      return refuse(`invalid branch name '${branch}'`, 400);
    }
    const baseBranch = input.baseBranch?.trim()
      ? input.baseBranch.trim()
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
      const openSameBranch = findOpenJobsForBranch(root, repo, branch);
      const challenged = openSameBranch.filter(isParkedOnChallenge);
      if (openSameBranch.length > challenged.length) {
        return refuse(`${repo} ${branch} is already queued or running`);
      }

      const repoDirPath = NodePath.join(root, "repos", repoKey(repo));
      const bundlesDir = NodePath.join(repoDirPath, "remote-bundles");
      const worktreesDir = NodePath.join(repoDirPath, "remote-worktrees");
      NodeFS.mkdirSync(bundlesDir, { recursive: true, mode: 0o700 });
      NodeFS.mkdirSync(worktreesDir, { recursive: true, mode: 0o700 });

      const nonce = NodeCrypto.randomBytes(6).toString("hex");
      const bundlePath = NodePath.join(bundlesDir, `${nonce}.bundle`);
      const tempRef = `refs/remotes/peer-bundle/${nonce}`;
      const safeBranch = branch.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 64);
      const wtPath = NodePath.join(worktreesDir, `${safeBranch}-${nonce}`);
      let keepWorktree = false;
      let prevBranchSha: string | null = null;
      let createdWorktree = false;

      NodeFS.writeFileSync(bundlePath, bundleBytes, { mode: 0o600 });
      try {
        let verified = await git(deps.run, primary, ["bundle", "verify", bundlePath]);
        if (verified.exitCode !== 0) {
          await git(deps.run, primary, ["fetch", "-q", "origin"]);
          verified = await git(deps.run, primary, ["bundle", "verify", bundlePath]);
        }
        if (verified.exitCode !== 0) {
          const detail = (verified.stderr || verified.stdout).trim().split("\n").at(-1) ?? "";
          return refuse(
            `controller is missing prerequisite commits for ${branch}; fetch/rebase onto origin/${baseBranch} and resubmit${detail ? ` (${detail})` : ""}`,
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
        if (fetchedSha !== input.headSha) {
          return refuse(
            `bundle head SHA mismatch for ${branch} (expected ${input.headSha.slice(0, 12)})`,
          );
        }

        const wtList = (await gitOut(deps.run, primary, ["worktree", "list", "--porcelain"])) ?? "";
        const branchRef = `refs/heads/${branch}`;
        const existingHolder = parseWorktreeBranches(wtList).find(
          (entry) => entry.branchRef === branchRef,
        );
        if (existingHolder) {
          if (!isStrictlyInside(existingHolder.worktree, worktreesDir)) {
            return refuse(
              `branch ${branch} is already checked out at ${existingHolder.worktree} on controller`,
            );
          }
          if (challenged.length > 0) {
            const premiseWhy = premiseProblem(root, repo, branch, input.body);
            if (premiseWhy) return refuse(premiseWhy);
            for (const job of challenged) {
              if (!supersedeChallengedJob(deps, job)) {
                return refuse(`${repo} ${branch} is already queued or running`);
              }
            }
          }
          await git(deps.run, primary, ["worktree", "remove", "--force", existingHolder.worktree]);
          NodeFS.rmSync(existingHolder.worktree, { recursive: true, force: true });
          await git(deps.run, primary, ["worktree", "prune"]);
        }

        prevBranchSha = await revParse(deps.run, primary, branchRef);
        const added = await git(deps.run, primary, [
          "worktree",
          "add",
          "-B",
          branch,
          wtPath,
          input.headSha,
        ]);
        if (added.exitCode !== 0) {
          return refuse(
            `could not prepare controller worktree for ${branch}: ${added.stderr.trim() || `exit ${added.exitCode}`}`,
          );
        }
        createdWorktree = true;

        let stdout = "";
        let stderr = "";
        const captureIo: CliIo = {
          stdout: (text) => {
            stdout += text;
          },
          stderr: (text) => {
            stderr += text;
          },
          env: process.env,
          cwd: wtPath,
        };

        if (!input.skipPreflight) {
          const checked = await checkSubmission(deps, {
            worktree: wtPath,
            branch,
            title: input.title,
            body: input.body,
          });
          if (!checked.ok) {
            return refuse(checked.reason);
          }
          const bodyTmp = NodePath.join(bundlesDir, `${nonce}-body.md`);
          try {
            NodeFS.writeFileSync(bodyTmp, input.body, { mode: 0o600 });
            const gates = await runLocalPreflightGates(
              deps,
              captureIo,
              checked.value,
              branch,
              bodyTmp,
              "submit",
            );
            if (!gates.ok) {
              return {
                httpStatus: 200,
                exitCode: gates.exitCode || 1,
                stdout,
                stderr,
              };
            }
          } finally {
            NodeFS.rmSync(bodyTmp, { force: true });
          }
        }

        const session = cleanText(input.session, 128) || undefined;
        const thread = cleanText(input.threadId, 128) || undefined;
        const originEnvironmentId = cleanText(input.senderEnvironmentId, 128) || undefined;
        const res = await submitJob(deps, {
          worktree: wtPath,
          branch,
          title: input.title,
          body: input.body,
          identity: { session, thread },
          resolvedReview: {
            source: input.review.source,
            log: input.review.log,
            ...(input.review.threadId ? { threadId: input.review.threadId } : {}),
          },
          originEnvironmentId,
        });
        if (!res.ok) {
          return refuse(res.reason);
        }
        keepWorktree = true;
        for (const warning of res.warnings) {
          stderr += `ship-queue: warning: ${warning}\n`;
        }
        stdout += `job=${res.id} log=${jobLogPath(root, res.id)}\n${watcherBlock(res.id, Boolean(res.record.thread_id?.trim()))}\n`;
        if (!input.noStart) {
          stdout += `${startWorker(root, res.id)}\n`;
        }
        return { httpStatus: 200, exitCode: 0, stdout, stderr, jobId: res.id };
      } finally {
        NodeFS.rmSync(bundlePath, { force: true });
        await git(deps.run, primary, ["update-ref", "-d", tempRef]).catch(() => {});
        if (createdWorktree && !keepWorktree) {
          await git(deps.run, primary, ["worktree", "remove", "--force", wtPath]).catch(() => {});
          NodeFS.rmSync(wtPath, { recursive: true, force: true });
          await git(deps.run, primary, ["worktree", "prune"]).catch(() => {});
          const branchRef = `refs/heads/${branch}`;
          if (prevBranchSha) {
            await git(deps.run, primary, [
              "update-ref",
              branchRef,
              prevBranchSha,
              input.headSha,
            ]).catch(() => {});
          } else {
            await git(deps.run, primary, ["update-ref", "-d", branchRef, input.headSha]).catch(
              () => {},
            );
          }
        }
      }
    });
  };

  const status: PeerShipQueueReceiver["Service"]["status"] = async (input) => {
    const args: string[] = [];
    if (input.json) args.push("--json");
    if (input.all) args.push("--all");
    if (input.limit !== undefined) {
      if (!Number.isInteger(input.limit) || input.limit <= 0 || input.limit > MAX_STATUS_LIMIT) {
        return {
          httpStatus: 400,
          exitCode: 64,
          stdout: "",
          stderr: `ship-queue: status --limit must be an integer between 1 and ${MAX_STATUS_LIMIT}\n`,
        };
      }
      args.push("--limit", String(input.limit));
    }
    if (input.ids.length > MAX_STATUS_IDS) {
      return {
        httpStatus: 400,
        exitCode: 64,
        stdout: "",
        stderr: `ship-queue: too many job IDs (max ${MAX_STATUS_IDS})\n`,
      };
    }
    for (const id of input.ids) {
      if (isJobId(id)) args.push(id);
    }
    let stdout = "";
    let stderr = "";
    const deps = getDeps();
    const exitCode = runStatus(
      deps,
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
        env: process.env,
        cwd: root,
      },
      args,
    );
    if (Buffer.byteLength(stdout, "utf8") > PEER_LINK_SHIP_QUEUE_MAX_STATUS_RESPONSE_BYTES) {
      return {
        httpStatus: 413,
        exitCode: 1,
        stdout: "",
        stderr: "ship-queue: status output exceeds maximum PeerLink response size\n",
      };
    }
    return { httpStatus: 200, exitCode, stdout, stderr };
  };

  const cancel: PeerShipQueueReceiver["Service"]["cancel"] = async (jobId) => {
    const deps = getDeps();
    if (!isJobId(jobId) || !readJob(root, jobId)) {
      return {
        httpStatus: 200,
        exitCode: 64,
        stdout: "",
        stderr: `ship-queue: no such job: ${jobId} in ${root}\n`,
      };
    }
    const res = cancelJob(deps, jobId);
    return res.ok
      ? { httpStatus: 200, exitCode: 0, stdout: `${res.message}\n`, stderr: "" }
      : { httpStatus: 200, exitCode: 1, stdout: "", stderr: `${res.message}\n` };
  };

  const streamWatch = async (
    deps: ShipQueueDeps,
    jobId: string,
    write: (event: PeerShipQueueStreamEvent) => void,
    signal: AbortSignal,
    initialLaunchedAt: string | null = null,
  ) => {
    const io: CliIo = {
      stdout: (text) => write({ type: "stdout", text }),
      stderr: (text) => write({ type: "stderr", text }),
      env: process.env,
      cwd: root,
    };
    const code = await watchJobWithWorker(
      deps,
      io,
      jobId,
      {
        quietMs: options.quietMs,
        signal,
        ...(options.waitForChange
          ? { waitForChange: (r, id) => options.waitForChange!(r, id, signal) }
          : {}),
      },
      startWorker,
      initialLaunchedAt,
    );
    if (!signal.aborted) {
      write({ type: "exit", code });
    }
  };

  const watch: PeerShipQueueReceiver["Service"]["watch"] = async (jobId, write, signal) => {
    const deps = getDeps();
    if (!isJobId(jobId) || !readJob(root, jobId)) {
      write({ type: "stderr", text: `ship-queue: no such job: ${jobId} in ${root}\n` });
      write({ type: "exit", code: 64 });
      return;
    }
    await streamWatch(deps, jobId, write, signal);
  };

  const resume: PeerShipQueueReceiver["Service"]["resume"] = async (input, write, signal) => {
    const deps = getDeps();
    const verb = input.verb === "override" ? "override" : "resume";
    if (!isJobId(input.jobId) || !input.reason.trim()) {
      write({ type: "stderr", text: `usage: ship-queue ${verb} JOB --reason "<why>"\n` });
      write({ type: "exit", code: 64 });
      return;
    }
    const reason = input.reason.slice(0, MAX_REASON_CHARS);
    const res = requestChallengeOverride(root, input.jobId, reason, deps.clock);
    if (!res.ok) {
      write({ type: "stderr", text: `${res.message}\n` });
      write({ type: "exit", code: 1 });
      return;
    }
    write({ type: "stdout", text: `${res.message}\n` });
    startWorker(root, input.jobId);
    await streamWatch(deps, input.jobId, write, signal, deps.clock.now());
  };

  const deploy: PeerShipQueueReceiver["Service"]["deploy"] = async (input, callerLabel, write) => {
    if (!isSafeDeployWhere(input.where)) {
      write({
        type: "stderr",
        text: `ship-queue: invalid deploy repository identifier '${input.where}'\n`,
      });
      write({ type: "exit", code: 1 });
      return;
    }
    if (input.env !== undefined && !VALID_DEPLOY_ENVS.has(input.env)) {
      write({ type: "stderr", text: `ship-queue: invalid --env '${input.env}'\n` });
      write({ type: "exit", code: 1 });
      return;
    }
    if (input.sha !== undefined && !DEPLOY_SHA_RE.test(input.sha)) {
      write({ type: "stderr", text: `ship-queue: invalid --sha '${input.sha}'\n` });
      write({ type: "exit", code: 1 });
      return;
    }
    if (input.runId !== undefined && !SAFE_RUN_ID_RE.test(input.runId)) {
      write({ type: "stderr", text: `ship-queue: invalid --run-id '${input.runId}'\n` });
      write({ type: "exit", code: 1 });
      return;
    }
    const primary = await resolveRegisteredPrimaryForDeploy(root, getDeps(), input.where);
    if (!primary) {
      write({
        type: "stderr",
        text: `ship-queue: unknown repo ${input.where}: register it on this controller first\n`,
      });
      write({ type: "exit", code: 1 });
      return;
    }
    const actor = cleanText(input.actor, 128) || `peer:${cleanText(callerLabel, 80) || "linked"}`;
    const threadId = cleanText(input.threadId, 128);
    const args: string[] = [];
    if (input.env) args.push("--env", input.env);
    if (input.sha) args.push("--sha", input.sha.toLowerCase());
    if (input.runId) args.push("--run-id", input.runId);
    if (threadId && SAFE_THREAD_ID_RE.test(threadId)) args.push("--thread-id", threadId);
    args.push("--actor", actor);
    if (input.json) args.push("--json");
    const exitCode = await runDeploy({ root, primary, args, write });
    write({ type: "exit", code: exitCode });
  };

  return PeerShipQueueReceiver.of({ submit, status, cancel, watch, resume, deploy });
}

const makeReceiverLayer = (options?: PeerShipQueueReceiverOptions) =>
  Layer.effect(
    PeerShipQueueReceiver,
    Effect.gen(function* () {
      const platform = options?.platform ?? (yield* HostProcess.Platform);
      return makePeerShipQueueReceiver({ ...options, platform });
    }),
  );

export const layerReceiver = makeReceiverLayer();
