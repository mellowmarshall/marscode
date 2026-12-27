// oxlint-disable effecttsgo/node-builtin-import -- A repo's CI turn by hand: `ci-busy` (checks or claims the repo turn for a caller PID), `ci-turn` (run a command holding it), and `ci-status`. The turn is the repo's lock a job's worker holds.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { SubcommandIo } from "./cliSubcommands.ts";
import { resolveRepoSlug } from "./gitQueries.ts";
import { listJobIds, readJob, repoLockPath } from "./jobStore.ts";
import { describeTurnHolder, heldByAncestor } from "./passTurn.ts";
import { isProcessAlive, processStartTicks, type ProcessIdentity } from "./processIdentity.ts";
import { claimLock, releaseRepoLock, repoLockHolder, tryAcquireRepoLock } from "./processLocks.ts";
import type { ShipQueueDeps } from "./types.ts";

/** The checkout's repo as its jobs name it: `ship-queue.repo`, else origin's `owner/name`; "" when none. */
async function slugOfDir(deps: ShipQueueDeps, dir: string): Promise<string> {
  return (await resolveRepoSlug(deps.run, dir, "origin")) ?? "";
}

function liveHolder(
  root: string,
  slug: string,
  alive: (id: ProcessIdentity) => boolean = isProcessAlive,
): ProcessIdentity | null {
  const holder = repoLockHolder(root, slug);
  return holder && alive(holder) ? holder : null;
}

/** An open job of the repo that is running or next in line: a hand run never jumps it. */
function jobInLine(root: string, slug: string): string | null {
  for (const id of listJobIds(root, { open: true })) {
    const job = readJob(root, id);
    if (
      job &&
      job.repo.toLowerCase() === slug &&
      (job.state === "queued" || job.state === "running")
    ) {
      return `job=${job.id} branch=${job.branch} (${job.state === "queued" ? "next in line" : "running"})`;
    }
  }
  return null;
}

interface CiBusyParsed {
  readonly take: boolean;
  readonly pidRaw?: string | undefined;
  readonly repo?: string | undefined;
}

const DIGITS_RE = /^\d+$/;

function parseCiBusyArgs(
  args: ReadonlyArray<string>,
):
  | { readonly ok: true; readonly value: CiBusyParsed }
  | { readonly ok: false; readonly error: string } {
  let take = false;
  let pidRaw: string | undefined;
  let repo: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--take") {
      take = true;
    } else if (a === "--pid") {
      const next = args[i + 1]?.trim();
      if (!next) return { ok: false, error: "--pid requires a value" };
      pidRaw = next;
      i += 1;
    } else if (a.startsWith("--pid=")) {
      const val = a.slice("--pid=".length).trim();
      if (!val) return { ok: false, error: "--pid requires a value" };
      pidRaw = val;
    } else if (a === "--repo") {
      const next = args[i + 1]?.trim();
      if (!next) return { ok: false, error: "--repo requires a value" };
      repo = next;
      i += 1;
    } else if (a.startsWith("--repo=")) {
      const val = a.slice("--repo=".length).trim();
      if (!val) return { ok: false, error: "--repo requires a value" };
      repo = val;
    } else {
      return { ok: false, error: `unknown ci-busy option '${a}'` };
    }
  }
  return { ok: true, value: { take, pidRaw, repo } };
}

function runChildCommand(cmd: string, cmdArgs: ReadonlyArray<string>, io: SubcommandIo): number {
  const child = NodeChildProcess.spawnSync(cmd, cmdArgs, {
    cwd: io.cwd,
    stdio: "inherit",
    env: { ...process.env, ...io.env },
  });
  if (child.error) {
    io.stderr(`ship-queue: cannot run ${cmd}: ${child.error.message}\n`);
    return 127;
  }
  if (child.status !== null) return child.status;
  const sigNum = child.signal ? (NodeOS.constants.signals[child.signal] ?? 1) : 1;
  return 128 + sigNum;
}

/**
 * `ci-busy [--take] [--pid PID] [--repo SLUG]`: exit 0 with the holder on stdout while anything
 * else holds the run's repo turn (refuse the run); exit 1 when the run may go. With `--take` (or
 * `SHIP_QUEUE_TURN_PID` / legacy `TREE_GUARD_RUN_PID`), a free turn is claimed for that PID until
 * it exits.
 */
export async function runCiBusy(
  root: string,
  io: SubcommandIo,
  deps: ShipQueueDeps,
  args: ReadonlyArray<string> = [],
): Promise<number> {
  const parsed = parseCiBusyArgs(args);
  if (!parsed.ok) {
    io.stderr(`ship-queue: ${parsed.error}\n`);
    return 64;
  }

  const envPid = io.env.SHIP_QUEUE_TURN_PID?.trim() || io.env.TREE_GUARD_RUN_PID?.trim();
  const take = parsed.value.take || Boolean(envPid);
  const pidStr = parsed.value.pidRaw || envPid || String(process.ppid);
  const pid = DIGITS_RE.test(pidStr) ? Number.parseInt(pidStr, 10) : Number.NaN;
  const start = Number.isInteger(pid) && pid > 1 ? processStartTicks(pid) : null;
  if (!start) {
    io.stderr(`ci-busy: no live run process '${pidStr}'\n`);
    return 2;
  }
  const run: ProcessIdentity = { pid, startTicks: start };
  let slug = (
    parsed.value.repo ||
    io.env.SHIP_QUEUE_TURN_REPO?.trim() ||
    io.env.TREE_GUARD_RUN_REPO?.trim() ||
    ""
  ).toLowerCase();
  if (!slug) {
    let cwd = io.cwd;
    try {
      cwd = NodeFS.readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      cwd = io.cwd || "/";
    }
    slug = await slugOfDir(deps, cwd);
  }
  if (!slug) {
    io.stdout(
      `nothing: the repo of run ${pid} cannot be determined (pass --repo OWNER/REPO or run inside a git checkout)\n`,
    );
    return 0;
  }
  const holder = liveHolder(root, slug, deps.isProcessAlive);
  if (holder) {
    if (heldByAncestor(holder, run)) return 1;
    io.stdout(`${describeTurnHolder(root, slug)}\n`);
    return 0;
  }
  const inLine = jobInLine(root, slug);
  if (inLine) {
    io.stdout(`${inLine}\n`);
    return 0;
  }
  if (!take) return 1;
  if (claimLock(repoLockPath(root, slug), run, deps.isProcessAlive)) return 1;
  io.stdout(`${describeTurnHolder(root, slug)}\n`);
  return 0;
}

/** `ci-turn [--repo SLUG] LABEL -- CMD...`: CMD by hand under its repo's turn, refused while it is held. Re-entrant for ancestor lock holders. */
export async function runCiTurn(
  root: string,
  args: ReadonlyArray<string>,
  io: SubcommandIo,
  deps: ShipQueueDeps,
): Promise<number> {
  const usage = "ship-queue: usage: ci-turn [--repo SLUG] LABEL -- CMD...\n";
  let rest = [...args];
  let slug = "";
  if (rest[0] === "--repo") {
    slug = (rest[1] ?? "").toLowerCase();
    rest = rest.slice(2);
  }
  const label = rest.shift();
  if (rest[0] === "--") rest.shift();
  if (!label || rest.length === 0) {
    io.stderr(usage);
    return 64;
  }
  if (!slug) slug = await slugOfDir(deps, io.cwd);
  if (!slug) {
    io.stderr(
      `ship-queue: ci-turn runs in a checkout whose origin is on GitHub; ${io.cwd} is not one\n`,
    );
    return 1;
  }
  const existingHolder = liveHolder(root, slug, deps.isProcessAlive);
  if (existingHolder && heldByAncestor(existingHolder, deps.self)) {
    return runChildCommand(rest[0]!, rest.slice(1), io);
  }
  const refuse = () => {
    io.stderr(
      `ship-queue: the CI turn of ${slug} is held by ${describeTurnHolder(root, slug)}; '${label}' is refused (run it again when that ends: ship-queue ci-status)\n`,
    );
    return 1;
  };
  const inLine = jobInLine(root, slug);
  if (inLine) {
    io.stderr(
      `ship-queue: ${inLine} is in line for the CI turn of ${slug}; '${label}' is refused (run it again when that ends: ship-queue ci-status)\n`,
    );
    return 1;
  }
  if (existingHolder || !tryAcquireRepoLock(root, slug, deps.self, deps.isProcessAlive)) {
    return refuse();
  }
  try {
    return runChildCommand(rest[0]!, rest.slice(1), io);
  } finally {
    releaseRepoLock(root, slug, deps.self);
  }
}

/** `ci-status [REPO]`: each repo's turn holder, and the jobs waiting behind it. */
export function runCiStatus(root: string, args: ReadonlyArray<string>, io: SubcommandIo): number {
  const want = args[0]?.toLowerCase();
  const jobs = listJobIds(root, { open: true }).flatMap((id) => {
    const job = readJob(root, id);
    return job ? [job] : [];
  });
  const slugs = new Set(jobs.map((j) => j.repo.toLowerCase()));
  const reposDir = NodePath.join(root, "repos");
  let shown = false;
  for (const slug of [...slugs].toSorted()) {
    if (want && slug !== want) continue;
    const holder = liveHolder(root, slug);
    const waiting = jobs.filter(
      (j) => j.repo.toLowerCase() === slug && j.worker?.pid !== holder?.pid,
    );
    if (!holder && waiting.length === 0) continue;
    shown = true;
    io.stdout(`ci turn ${slug}: ${holder ? describeTurnHolder(root, slug) : "none"}\n`);
    waiting.forEach((j, n) => io.stdout(`  waiting ${n + 1}: job=${j.id} branch=${j.branch}\n`));
  }
  if (!shown && NodeFS.existsSync(reposDir)) {
    for (const key of NodeFS.readdirSync(reposDir).toSorted()) {
      const holder = repoLockHolder(root, key);
      if (!holder || !isProcessAlive(holder) || (want && key !== want.replace("/", "_"))) continue;
      shown = true;
      io.stdout(`ci turn ${key}: ${describeTurnHolder(root, key)}\n`);
    }
  }
  if (!shown) io.stdout("ci turn: none\n");
  return 0;
}
