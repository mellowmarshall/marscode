#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Headless `ship-queue` CLI: submit, watch, status, cancel, and the queue worker.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { bindGuardJob, identifyGuardThread } from "@t3tools/guard-protocol/client";
import { migrateLegacyMarscodeConfig } from "@t3tools/guard-protocol/config-home";
import {
  anchorGuardDeployChild,
  notifyGuardDeployDone,
  requestDeployApproval,
} from "@t3tools/guard-protocol/deploy-request";

import { isParkedOnChallenge, requestChallengeOverride } from "./challengeGate.ts";
import { makeRemoteExceptionsSyncer } from "./ciExceptionsSync.ts";
import { makeRemoteHostSyncChecker } from "./ciHostSync.ts";
import { manifestCiPlacer } from "./ciPlacement.ts";
import { EXTENDED_USAGE, runExtendedCommand } from "./cliCommands.ts";
import { ghForge } from "./ghForge.ts";
import { runHostsSubcommand, runPinsSubcommand, runVersionSubcommand } from "./cliSubcommands.ts";
import { runDepsSubcommand } from "./depsCli.ts";
import { makeOsvVulnerabilityGate } from "./houseOsvGate.ts";
import {
  gitleaksScanner,
  guardProtocolGuard,
  makeGuardMergedHook,
  playbookDeclarationChallenger,
} from "./houseGate.ts";
import { scannerCommentHygieneGate, scannerHygieneGate } from "./hygieneGate.ts";
import { isEnded, isJobId, jobLogPath, listJobIds, readJob, readLog } from "./jobStore.ts";
import { lastMarker, SHIP_QUEUE_STAGE_AFTER, SHIP_QUEUE_STAGE_MARKERS } from "./markers.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { currentProcessIdentity, isProcessAlive } from "./processIdentity.ts";
import { claimLock, releaseLock, versionWorkerLockPath, workerLockPath } from "./processLocks.ts";
import { submitJob } from "./submit.ts";
import { parseSubmitReviewFlags } from "./submitReview.ts";
import type { ShipQueueDeps } from "./types.ts";
import { fileChangeWaiter, watchJob } from "./watcher.ts";
import { cancelJob, dispatchRepoDrains, hasOpenJobsForWorker, runDueWork } from "./worker.ts";
import { hasLiveWorkerForJob, launchDetachedWorker } from "./workerLauncher.ts";
import { readCurrentWorkerVersion, resolveCurrentWorkerVersion } from "./workerVersion.ts";

const QUIET_MS = 300_000;
export const WATCHER_WAIT_MS = 60_000;
const WATCH_POLL_MS = 2_000;
const WORK_TICK_MS = 2_000;
// A launched worker takes a moment to claim its lock; a watch does not launch another meanwhile.
const WORKER_RELAUNCH_MS = 30_000;

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
}

export interface CliOptions {
  readonly deps?: Partial<ShipQueueDeps> | undefined;
  readonly io?: Partial<CliIo> | undefined;
  /** Starts the detached worker after a submit or for a watched job with none; the default spawns `ship-queue work`. */
  readonly startWorker?: ((root: string, jobId?: string) => string) | undefined;
  readonly waitForChange?: ((root: string, id: string) => () => Promise<void>) | undefined;
  /** The submitter's kernel-verified thread ("" when none); the default asks the guard broker. */
  readonly identifyThread?: (() => Promise<string>) | undefined;
  /** Records the job's verified thread, worktree and branch with the broker; ok when bound. */
  readonly bindJob?:
    | ((input: {
        readonly jobId: string;
        readonly worktree: string;
        readonly branch: string;
      }) => Promise<boolean | { readonly ok: boolean; readonly error?: string | undefined }>)
    | undefined;
  readonly quietMs?: number | undefined;
  readonly workTickMs?: number | undefined;
}

export function resolveQueueRoot(env: Readonly<Record<string, string | undefined>>): string {
  const fromEnv = env.SHIP_QUEUE_ROOT?.trim();
  return fromEnv || NodePath.join(NodeOS.homedir(), ".local", "share", "ship-queue");
}

export function defaultDeps(root: string): ShipQueueDeps {
  return {
    root,
    run: nodeProcessRunner,
    forge: ghForge(nodeProcessRunner),
    guard: guardProtocolGuard,
    secretScan: gitleaksScanner(nodeProcessRunner),
    vulnerabilityScan: makeOsvVulnerabilityGate(nodeProcessRunner),
    hygieneScan: scannerHygieneGate(nodeProcessRunner),
    commentHygieneScan: scannerCommentHygieneGate(nodeProcessRunner),
    declarationChallenge: playbookDeclarationChallenger(nodeProcessRunner),
    ciPlacer: manifestCiPlacer({ queueRoot: root }),
    ensureRemoteHostCurrent: makeRemoteHostSyncChecker(root),
    syncRemoteExceptions: makeRemoteExceptionsSyncer(),
    clock: { now: () => new Date().toISOString() },
    isProcessAlive,
    self: currentProcessIdentity(),
    watcherWaitMs: WATCHER_WAIT_MS,
    onMerged: [makeGuardMergedHook()],
    requestDeployApproval: (input) => requestDeployApproval(input),
    onDeployChildSpawned: async ({ repo, childPid }) => {
      await anchorGuardDeployChild({ repo, childPid });
    },
    onDeployFinished: async ({ repo }) => {
      await notifyGuardDeployDone({ repo });
    },
  };
}

function startDetachedWorker(root: string, env: CliIo["env"], jobId?: string): string {
  const res = launchDetachedWorker({
    root,
    cliPath: NodeURL.fileURLToPath(import.meta.url),
    env,
    isAlive: isProcessAlive,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone CLI has no Effect runtime.
    platform: NodeOS.platform(),
    ...(jobId ? { jobId } : {}),
  });
  return res.kind === "spawned" ? `worker=${res.via}` : `worker=running pid=${res.pid}`;
}

async function verifiedSubmitterThread(env: CliIo["env"]): Promise<string> {
  const res = await identifyGuardThread({ env: { ...env } });
  return res.ok ? (res.threadId?.trim() ?? "") : "";
}

function stageOf(logText: string): string {
  let stage = "";
  for (const line of logText.split("\n")) {
    const prefix = SHIP_QUEUE_STAGE_MARKERS.find((p) => line.startsWith(p));
    if (prefix) stage = SHIP_QUEUE_STAGE_AFTER[prefix] ?? stage;
  }
  return stage;
}

function watcherBlock(id: string, bound: boolean): string {
  return [
    bound
      ? "The job is bound to your thread, so it runs without a watch: T3 tells your thread when the owner decides and when the job ends. To follow it anyway:"
      : "Arm the watcher now, before anything else: the job does not start without one.",
    `  ship-queue watch ${id}`,
    "The watch prints each marker as it lands and exits on DONE job= (0) or FAILED reason= (1).",
    "It exits 2 on QUIET job= (the job keeps running; look, then re-arm or cancel), 3 on",
    "ACTION_REQUIRED job= (the owner approves the protected diff; the job then resumes on its own,",
    "and fails automatically if the approval window expires or is denied), and 4 on CHALLENGED job=",
    `(the playbook review placed it on a 60s hold without blocking the queue: cancel with ship-queue cancel ${id}, fix, and resubmit, or resume and watch until completion with ship-queue resume ${id} --reason "<why>").`,
    "Outcome lines: REBASED, STEP name=, PUSH_EXIT=, PR=, MERGE_EXIT=, CLEANED, then DONE or FAILED reason=.",
  ].join("\n");
}

function parseResumeArgs(args: ReadonlyArray<string>): {
  readonly id: string;
  readonly reason: string;
} {
  let id = "";
  let reason = "";
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--reason") {
      reason = args[i + 1] ?? "";
      i += 1;
      continue;
    }
    if (arg.startsWith("--reason=")) {
      reason = arg.slice("--reason=".length);
      continue;
    }
    if (!id && !arg.startsWith("-")) id = arg;
  }
  return { id, reason };
}

function heldChallengeJobIds(root: string): string[] {
  return listJobIds(root, { open: true }).filter((jobId) => {
    const job = readJob(root, jobId);
    return job !== null && !isEnded(job) && isParkedOnChallenge(job);
  });
}

function watchJobWithWorker(
  deps: ShipQueueDeps,
  io: CliIo,
  id: string,
  options: CliOptions,
  startWorker: (root: string, jobId?: string) => string,
  initialLaunchedAt: string | null = null,
): Promise<number> {
  const { root } = deps;
  let launchedAt = initialLaunchedAt;
  const cliEntry = NodeURL.fileURLToPath(import.meta.url);
  const ensureWorker = () => {
    if (
      hasLiveWorkerForJob({
        root,
        jobId: id,
        isAlive: deps.isProcessAlive,
        fallbackCliPath: cliEntry,
      })
    ) {
      return;
    }
    const now = deps.clock.now();
    if (launchedAt !== null && Date.parse(now) - Date.parse(launchedAt) < WORKER_RELAUNCH_MS) {
      return;
    }
    launchedAt = now;
    io.stderr(`ship-queue: job ${id} has no live worker; ${startWorker(root, id)}\n`);
  };
  return watchJob({
    root,
    id,
    self: deps.self,
    ensureWorker,
    clock: deps.clock,
    quietMs: options.quietMs ?? QUIET_MS,
    write: (line) => io.stdout(`${line}\n`),
    waitForChange: (options.waitForChange ?? ((r, j) => fileChangeWaiter(r, j, WATCH_POLL_MS)))(
      root,
      id,
    ),
  });
}

/** One worker per pinned version (zero global drain lock across versions), recorded with its start time. */
async function runWork(
  deps: ShipQueueDeps,
  io: CliIo,
  once: boolean,
  tickMs: number = WORK_TICK_MS,
): Promise<number> {
  const selfVersion = deps.workerVersion?.version;
  const primaryLock = selfVersion
    ? versionWorkerLockPath(deps.root, selfVersion)
    : workerLockPath(deps.root);
  if (!claimLock(primaryLock, deps.self, deps.isProcessAlive)) {
    io.stdout("ship-queue: a worker is already running\n");
    return 0;
  }
  const legacyLock = workerLockPath(deps.root);
  if (selfVersion) {
    // Best-effort legacy lock pointer; never blocks a newer version worker when an older one is draining.
    claimLock(legacyLock, deps.self, deps.isProcessAlive);
  }
  const activeRepos = new Map<string, Promise<void>>();
  let fatalErr: unknown = null;
  try {
    if (once) {
      const res = await runDueWork(deps);
      for (const id of res.ended) io.stdout(`ended job=${id}\n`);
      return 0;
    }
    for (;;) {
      dispatchRepoDrains(deps, activeRepos, {
        onEnded: (id) => io.stdout(`ended job=${id}\n`),
        onError: (err) => {
          fatalErr ??= err;
        },
      });
      if (fatalErr !== null) throw fatalErr;
      const currentVersion = readCurrentWorkerVersion(deps.root)?.version;
      if (activeRepos.size === 0 && !hasOpenJobsForWorker(deps.root, selfVersion, currentVersion)) {
        return 0;
      }
      await new Promise((resolve) => setTimeout(resolve, tickMs));
    }
  } catch (err) {
    // A detached worker has no terminal; its own failures land beside the queue.
    NodeFS.appendFileSync(
      NodePath.join(deps.root, "worker.log"),
      `${deps.clock.now()} worker ${deps.self.pid}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    return 1;
  } finally {
    if (activeRepos.size > 0) await Promise.allSettled(activeRepos.values());
    releaseLock(primaryLock, deps.self);
    if (selfVersion) releaseLock(legacyLock, deps.self);
  }
}

function runStatus(deps: ShipQueueDeps, io: CliIo, args: ReadonlyArray<string>): number {
  const json = args.includes("--json");
  const ids = args.filter((a) => a !== "--json");
  const selected = ids.length > 0 ? ids.filter(isJobId) : listJobIds(deps.root);
  const jobs = selected.flatMap((id) => {
    const job = readJob(deps.root, id);
    if (!job) return [];
    const log = readLog(deps.root, id);
    const workerAlive = job.worker ? deps.isProcessAlive(job.worker) : false;
    return [
      { ...job, last_marker: lastMarker(log), stage: stageOf(log), worker_alive: workerAlive },
    ];
  });
  if (json) {
    io.stdout(`${JSON.stringify({ queue_root: deps.root, jobs })}\n`);
  } else {
    for (const job of jobs)
      io.stdout(`${job.id} ${job.state} ${job.branch} :: ${job.last_marker}\n`);
  }
  return 0;
}

export async function runShipQueueCli(
  argv: ReadonlyArray<string>,
  options: CliOptions = {},
): Promise<number> {
  const io: CliIo = {
    stdout: options.io?.stdout ?? ((t) => void process.stdout.write(t)),
    stderr: options.io?.stderr ?? ((t) => void process.stderr.write(t)),
    env: options.io?.env ?? process.env,
    cwd: options.io?.cwd ?? process.cwd(),
  };
  const root = options.deps?.root ?? resolveQueueRoot(io.env);
  NodeFS.mkdirSync(root, { recursive: true });
  const workerVersion =
    options.deps?.workerVersion ??
    resolveCurrentWorkerVersion({
      root,
      fallbackCliPath: NodeURL.fileURLToPath(import.meta.url),
      env: io.env,
    });
  const deps: ShipQueueDeps = { ...defaultDeps(root), ...options.deps, root, workerVersion };
  const [sub, ...rest] = argv;
  const startWorker =
    options.startWorker ?? ((r: string, jobId?: string) => startDetachedWorker(r, io.env, jobId));
  const usage = `ship-queue <submit [--review FILE] [--review-thread ID] WORKTREE BRANCH TITLE BODY.md [--no-start] | watch JOB | status [--json] [JOB...] | cancel JOB | resume JOB --reason WHY | work [--once] | hosts ... | deps ... | pins ... | version ... | ${EXTENDED_USAGE}>\n`;

  if (!sub || sub === "--help" || sub === "-h") {
    io.stdout(usage);
    return 0;
  }
  if (sub === "submit") {
    const flags = parseSubmitReviewFlags(rest.filter((a) => a !== "--no-start"));
    if (!flags.ok) {
      io.stderr(`ship-queue: refused: ${flags.reason}\n`);
      return 64;
    }
    const [worktree, branch, title, bodyFile] = flags.rest;
    if (!worktree || !branch || title === undefined || !bodyFile) {
      io.stderr(usage);
      return 64;
    }
    let body: string;
    try {
      body = NodeFS.readFileSync(NodePath.resolve(io.cwd, bodyFile), "utf8");
    } catch {
      io.stderr(`ship-queue: refused: body file not readable: ${bodyFile}\n`);
      return 1;
    }
    // The job's thread decides whose owner grants its worker may use, so it comes from the
    // broker's view of this process, never from the caller's environment.
    const thread = await (options.identifyThread ?? (() => verifiedSubmitterThread(io.env)))();
    const res = await submitJob(deps, {
      worktree: NodePath.resolve(io.cwd, worktree),
      branch,
      title,
      body,
      identity: { session: io.env.SHIP_QUEUE_AGENT_SESSION, thread },
      // Every CLI submit presents its adversarial review log, as the legacy queue's did.
      review: {
        file: flags.review.file ? NodePath.resolve(io.cwd, flags.review.file) : undefined,
        thread: flags.review.thread,
        bodyPath: NodePath.resolve(io.cwd, bodyFile),
        t3Home: io.env.T3CODE_HOME,
      },
    });
    if (!res.ok) {
      io.stderr(`ship-queue: refused: ${res.reason}\n`);
      return 1;
    }
    for (const warning of res.warnings) io.stderr(`ship-queue: warning: ${warning}\n`);
    let unboundWhy = thread ? "" : "the guard broker could not verify your agent thread";
    if (thread) {
      const bind =
        options.bindJob ?? (async (input) => bindGuardJob({ ...input, env: { ...io.env } }));
      const raw = await bind({ jobId: res.id, worktree: res.record.worktree, branch });
      const bound = typeof raw === "boolean" ? { ok: raw } : raw;
      if (!bound.ok) {
        const reason = bound.error?.trim() ? ` (${bound.error.trim()})` : "";
        unboundWhy = `the guard broker did not bind this job to your thread${reason}`;
      }
    }
    if (unboundWhy) {
      io.stderr(
        `ship-queue: warning: ${unboundWhy}; if the job changes protected files it fails with reason=unbound instead of asking the owner. Cancel it and run ship-queue submit again from your agent thread's shell while T3 Code is running\n`,
      );
    }
    io.stdout(
      `job=${res.id} log=${jobLogPath(root, res.id)}\n${watcherBlock(res.id, Boolean(res.record.thread_id?.trim()))}\n`,
    );
    if (!rest.includes("--no-start")) io.stdout(`${startWorker(root, res.id)}\n`);
    return 0;
  }
  if (sub === "watch" || sub === "cancel") {
    const id = rest[0] ?? "";
    if (!isJobId(id) || !readJob(root, id)) {
      io.stderr(`ship-queue: no such job: ${id} in ${root}\n`);
      return 64;
    }
    if (sub === "cancel") {
      const res = cancelJob(deps, id);
      (res.ok ? io.stdout : io.stderr)(`${res.message}\n`);
      return res.ok ? 0 : 1;
    }
    return watchJobWithWorker(deps, io, id, options, startWorker);
  }
  if (sub === "resume" || sub === "override") {
    const { id, reason } = parseResumeArgs(rest);
    if (!isJobId(id) || !reason.trim()) {
      io.stderr(`usage: ship-queue ${sub} JOB --reason "<why>"\n`);
      if (!id) {
        const held = heldChallengeJobIds(root);
        if (held.length > 0) io.stderr(`jobs currently on hold: ${held.join(", ")}\n`);
      }
      return 64;
    }
    const res = requestChallengeOverride(root, id, reason, deps.clock);
    if (!res.ok) {
      io.stderr(`${res.message}\n`);
      return 1;
    }
    io.stdout(`${res.message}\n`);
    startWorker(root, id);
    return watchJobWithWorker(deps, io, id, options, startWorker, deps.clock.now());
  }
  if (sub === "status") return runStatus(deps, io, rest);
  if (sub === "work") return runWork(deps, io, rest.includes("--once"), options.workTickMs);
  if (sub === "hosts") return runHostsSubcommand(root, rest, io);
  if (sub === "deps") return runDepsSubcommand(root, rest, io);
  if (sub === "pins") return runPinsSubcommand(rest, io);
  if (sub === "version") return runVersionSubcommand(root, rest, io, deps);
  const extended = await runExtendedCommand(sub, rest, {
    root,
    io,
    deps,
    cliPath: NodeURL.fileURLToPath(import.meta.url),
  });
  if (extended !== null) return extended;
  io.stderr(`ship-queue: unknown command '${sub}'\n${usage}`);
  return 64;
}

function isInvokedAsMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return (
      NodeFS.realpathSync(process.argv[1]) ===
      NodeFS.realpathSync(NodeURL.fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isInvokedAsMain()) {
  migrateLegacyMarscodeConfig();
  runShipQueueCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`ship-queue: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
