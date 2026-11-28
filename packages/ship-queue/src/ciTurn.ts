// @effect-diagnostics nodeBuiltinImport:off globalDate:off - A repo's CI turn by hand: `ci-busy` (the host tree guard asks it before a gate run), `ci-turn` (run a command holding it), and `ci-status`. The turn is the repo's lock a job's worker holds.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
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

function liveHolder(root: string, slug: string): ProcessIdentity | null {
  const holder = repoLockHolder(root, slug);
  return holder && isProcessAlive(holder) ? holder : null;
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

/**
 * `ci-busy`: exit 0 with the holder on stdout while anything else holds the run's repo turn (the
 * guard refuses the run); exit 1 when the run may go. Asked by the guard (TREE_GUARD_RUN_PID), a
 * free turn is taken for that run until it exits; asked by hand, it only answers.
 */
export async function runCiBusy(
  root: string,
  io: SubcommandIo,
  deps: ShipQueueDeps,
): Promise<number> {
  const take = Boolean(io.env.TREE_GUARD_RUN_PID);
  const pid = Number.parseInt(io.env.TREE_GUARD_RUN_PID ?? String(process.ppid), 10);
  const start = Number.isInteger(pid) && pid > 0 ? processStartTicks(pid) : null;
  if (!start) {
    io.stderr(`ci-busy: no live run process '${io.env.TREE_GUARD_RUN_PID ?? process.ppid}'\n`);
    return 2;
  }
  const run: ProcessIdentity = { pid, startTicks: start };
  let slug = (io.env.TREE_GUARD_RUN_REPO ?? "").trim().toLowerCase();
  if (!slug) {
    let cwd = "/";
    try {
      cwd = NodeFS.readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      cwd = "/";
    }
    slug = await slugOfDir(deps, cwd);
  }
  if (!slug) {
    io.stdout(
      `nothing: the repo of run ${pid} cannot be told (TREE_GUARD_RUN_REPO='${io.env.TREE_GUARD_RUN_REPO ?? ""}'); re-run the host guard install\n`,
    );
    return 0;
  }
  const holder = liveHolder(root, slug);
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
  if (claimLock(repoLockPath(root, slug), run, isProcessAlive)) return 1;
  io.stdout(`${describeTurnHolder(root, slug)}\n`);
  return 0;
}

/** `ci-turn [--repo SLUG] LABEL -- CMD...`: CMD by hand under its repo's turn, refused while it is held. */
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
  if (liveHolder(root, slug) || !tryAcquireRepoLock(root, slug, deps.self, deps.isProcessAlive)) {
    return refuse();
  }
  try {
    const child = NodeChildProcess.spawnSync(rest[0]!, rest.slice(1), {
      cwd: io.cwd,
      stdio: "inherit",
      env: { ...process.env, ...io.env },
    });
    if (child.error) {
      io.stderr(`ship-queue: cannot run ${rest[0]}: ${child.error.message}\n`);
      return 127;
    }
    return child.status ?? 128 + (child.signal ? 1 : 0);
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
