#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Headless `ship-queue` CLI: submit, watch, status, cancel, and the queue worker.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { identifyGuardThread } from "@t3tools/guard-protocol/client";
import { migrateLegacyMarscodeConfig } from "@t3tools/guard-protocol/config-home";
import {
  anchorGuardDeployChild,
  notifyGuardDeployDone,
  requestDeployApproval,
} from "@t3tools/guard-protocol/deploy-request";

import { SHIP_QUEUE_FORWARD_PROTOCOL_VERSION } from "@t3tools/guard-protocol/ship-queue-forward";

import { isParkedOnChallenge, requestChallengeOverride } from "./challengeGate.ts";
import {
  buildForwardResume,
  buildForwardWatchOrCancel,
  maybeForwardDeploy,
  maybeForwardSubmit,
  tryForwardDirectCommand,
} from "./cliForward.ts";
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
import { isEnded, isJobId, listJobIds, readJob, readLog } from "./jobStore.ts";
import { lastMarker, SHIP_QUEUE_STAGE_AFTER, SHIP_QUEUE_STAGE_MARKERS } from "./markers.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { currentProcessIdentity, isProcessAlive } from "./processIdentity.ts";
import { runSubmitCli } from "./submitCli.ts";
import type { ShipQueueDeps } from "./types.ts";
import { fileChangeWaiter, watchJob } from "./watcher.ts";
import { cancelJob } from "./worker.ts";
import { hasLiveWorkerForJob, launchDetachedWorker } from "./workerLauncher.ts";
import { runWork } from "./workerLoop.ts";
import { resolveCurrentWorkerVersion } from "./workerVersion.ts";

const QUIET_MS = 300_000;
export const WATCHER_WAIT_MS = 60_000;
const WATCH_POLL_MS = 2_000;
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
  /** Explicit local forwarding socket path (tests). */
  readonly forwardSocketPath?: string | undefined;
  /** Allows `T3_SHIP_QUEUE_FORWARD_SOCKET` + test home override when `HOST_GUARDS_TEST=1` (tests). */
  readonly allowForwardTestOverride?: boolean | undefined;
  /** Explicit T3 state directory for fail-closed controllerPeerId lookup (tests). */
  readonly t3StateDir?: string | undefined;
  /** Optional abort signal for interrupting forwarded streaming commands. */
  readonly signal?: AbortSignal | undefined;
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

export function watcherBlock(
  id: string,
  bound: boolean,
  options?: {
    readonly remote?: boolean | undefined;
    readonly boundRemote?: boolean | undefined;
  },
): string {
  const heading = options?.remote
    ? bound && options.boundRemote
      ? "The job is bound to your thread on the controller, so it runs without a watch: T3 tells your thread when the owner decides, when it is CHALLENGED, and when the job ends. To follow it anyway:"
      : bound
        ? "This job was forwarded to a remote controller (thread notices are not delivered back here yet); follow it with:"
        : "This job was forwarded to a remote controller without a verified thread. Arm the watcher now, before anything else: the job does not start without one."
    : bound
      ? "The job is bound to your thread, so it runs without a watch: T3 tells your thread when the owner decides, when it is CHALLENGED, and when the job ends. To follow it anyway:"
      : "Arm the watcher now, before anything else: the job does not start without one.";
  return [
    heading,
    `  ship-queue watch ${id}`,
    "The watch prints each marker as it lands and exits on DONE job= (0) or FAILED reason= (1).",
    "It exits 2 on QUIET job= (the job keeps running; look, then re-arm or cancel), 3 on",
    "ACTION_REQUIRED job= (the owner approves the protected diff; the job then resumes on its own,",
    "and fails automatically if the approval window expires or is denied), and 4 on CHALLENGED job=",
    `(the playbook review placed it on a 60s hold without blocking the queue: cancel with ship-queue cancel ${id}, fix, and resubmit, or resume and watch until completion with ship-queue resume ${id} --reason "<why>").`,
    "Outcome lines: REBASED, STEP name=, PUSH_EXIT=, PR=, MERGE_EXIT=, CLEANED, then DONE or FAILED reason=.",
  ].join("\n");
}

export function parseResumeArgs(args: ReadonlyArray<string>): {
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

export function heldChallengeJobIds(root: string): string[] {
  return listJobIds(root, { open: true }).filter((jobId) => {
    const job = readJob(root, jobId);
    return job !== null && !isEnded(job) && isParkedOnChallenge(job);
  });
}

export function watchJobWithWorker(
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
    waitForChange: (
      options.waitForChange ?? ((r, j) => fileChangeWaiter(r, j, WATCH_POLL_MS, options.signal))
    )(root, id),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

const DEFAULT_STATUS_LIMIT = 100;

export function parseStatusArgs(args: ReadonlyArray<string>):
  | {
      readonly ok: true;
      readonly json: boolean;
      readonly all: boolean;
      readonly limit: number;
      readonly ids: ReadonlyArray<string>;
    }
  | { readonly ok: false; readonly error: string } {
  let json = false;
  let all = false;
  let limit = DEFAULT_STATUS_LIMIT;
  const ids: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--all") {
      all = true;
      continue;
    }
    if (arg === "--limit" || arg.startsWith("--limit=")) {
      const raw = arg === "--limit" ? args[++i] : arg.slice("--limit=".length);
      if (!raw || !/^\d+$/.test(raw) || Number(raw) <= 0) {
        return { ok: false, error: "status --limit requires a positive integer" };
      }
      limit = Number(raw);
      continue;
    }
    ids.push(arg);
  }
  return { ok: true, json, all, limit, ids };
}

export function runStatus(deps: ShipQueueDeps, io: CliIo, args: ReadonlyArray<string>): number {
  const parsed = parseStatusArgs(args);
  if (!parsed.ok) {
    io.stderr(`ship-queue: ${parsed.error}\n`);
    return 64;
  }
  const { json, all, limit, ids } = parsed;
  const explicit = ids.length > 0;
  const allIds = explicit ? [] : listJobIds(deps.root);
  const openIds = explicit ? [] : listJobIds(deps.root, { open: true });
  const selected = explicit
    ? ids.filter(isJobId)
    : all
      ? allIds
      : [...new Set([...openIds, ...allIds.slice(-limit)])].toSorted(
          (a, b) => Number(a) - Number(b),
        );
  const compactSummary = json && !explicit && !all;
  const jobs = selected.flatMap((id) => {
    const job = readJob(deps.root, id);
    if (!job) return [];
    const log = readLog(deps.root, id);
    const workerAlive = job.worker ? deps.isProcessAlive(job.worker) : false;
    const baseJob = compactSummary ? omitStatusHeavyFields(job) : job;
    return [
      { ...baseJob, last_marker: lastMarker(log), stage: stageOf(log), worker_alive: workerAlive },
    ];
  });
  if (json) {
    const payload = explicit
      ? { queue_root: deps.root, jobs }
      : {
          queue_root: deps.root,
          open_count: jobs.filter((job) => !isEnded(job)).length,
          total_count: allIds.length,
          jobs,
        };
    io.stdout(`${JSON.stringify(payload)}\n`);
  } else {
    for (const job of jobs)
      io.stdout(`${job.id} ${job.state} ${job.branch} :: ${job.last_marker}\n`);
  }
  return 0;
}

function omitStatusHeavyFields(
  job: NonNullable<ReturnType<typeof readJob>>,
): Omit<NonNullable<ReturnType<typeof readJob>>, "proof_run"> {
  const { proof_run: _proofRun, ...rest } = job;
  return rest;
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
  const usage = `ship-queue <submit [--review FILE] [--review-thread ID] [--commit MSG] [--add PATH]... [--skip-preflight] WORKTREE BRANCH TITLE BODY.md [--no-start] | watch JOB | status [--json] [--all | --limit N] [JOB...] | cancel JOB | resume JOB --reason WHY | work [--once] | hosts ... | deps ... | pins ... | version ... | ${EXTENDED_USAGE}>\n`;

  if (!sub || sub === "--help" || sub === "-h") {
    io.stdout(usage);
    return 0;
  }
  if (sub === "submit") {
    const identifyThread = options.identifyThread ?? (() => verifiedSubmitterThread(io.env));
    const forwarded = await maybeForwardSubmit({ rest, usage, deps, io, options, identifyThread });
    if (forwarded !== null) return forwarded;
    return runSubmitCli({
      root,
      rest,
      usage,
      deps,
      io,
      options,
      identifyThread,
      startWorker,
      watcherBlock,
    });
  }
  if (sub === "watch" || sub === "cancel") {
    const id = rest[0] ?? "";
    const forwardReq = buildForwardWatchOrCancel(sub, id);
    if (forwardReq) {
      const forwarded = await tryForwardDirectCommand(forwardReq, io, options);
      if (forwarded !== null) return forwarded;
    }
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
    const forwardReq = buildForwardResume(sub, id, reason);
    if (forwardReq) {
      const forwarded = await tryForwardDirectCommand(forwardReq, io, options);
      if (forwarded !== null) return forwarded;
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
  if (sub === "status") {
    const parsed = parseStatusArgs(rest);
    if (!parsed.ok) {
      io.stderr(`ship-queue: ${parsed.error}\n`);
      return 64;
    }
    const forwarded = await tryForwardDirectCommand(
      {
        v: SHIP_QUEUE_FORWARD_PROTOCOL_VERSION,
        op: "status",
        json: parsed.json,
        all: parsed.all,
        limit: parsed.limit,
        ids: parsed.ids,
      },
      io,
      options,
    );
    if (forwarded !== null) return forwarded;
    return runStatus(deps, io, rest);
  }
  if (sub === "deploy") {
    const forwarded = await maybeForwardDeploy({ rest, deps, io, options });
    if (forwarded !== null) return forwarded;
  }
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
  process.umask(0o022);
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
