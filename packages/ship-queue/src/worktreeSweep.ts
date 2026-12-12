// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- `ship-queue sweep [--dry-run] [DIR]`: the idle sweep of merged or closed branches' worktrees in repos that ship through this queue.
/**
 * Per branch, its newest PR decides: open or in flight, nothing; merged or closed at its head, the
 * worktree, local and remote branch go; otherwise `branchVerdict` sweeps, archives or keeps it.
 * Dirty, locked, in-use and installed worktrees and the primary checkout are kept and reported.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { loadHostConfig } from "@t3tools/host-guards/host-config";

import { branchVerdict, type BranchVerdict } from "./branchVerdict.ts";
import type { SubcommandIo } from "./cliSubcommands.ts";
import { git, gitOut, isAncestor, primaryOf } from "./gitQueries.ts";
import { gitNet, originDefault } from "./originHead.ts";
import {
  OWNER_FATAL,
  branchPr,
  declNamesRepo,
  resolveSweepOwner,
  shippingPrimaries,
  type BranchPr,
  type ShippingPrimary,
  type SweepScope,
} from "./sweepScope.ts";
import type { ShipQueueDeps } from "./types.ts";
import { openJobsByRepo } from "./worker.ts";
import {
  canReadProcesses,
  defaultInUseSources,
  inUse,
  processCwds,
  type InUseSources,
} from "./worktreeInUse.ts";
import {
  branchWorktrees,
  dropBranch,
  installedCurrent,
  removeCleanWorktree,
  worktreeWork,
} from "./worktreeInventory.ts";

export const SWEEP_USAGE = "usage: ship-queue sweep [--dry-run] [DIR]\n";

/** Test seams: what the host guards exempt and where agent session records live. */
export interface SweepOptions {
  readonly exemptRepos?: ReadonlySet<string> | undefined;
  readonly inUseSources?: InUseSources | undefined;
}

type SweepDeps = Pick<ShipQueueDeps, "run" | "clock">;

const PR_FETCH_CONCURRENCY = 6;

interface CloneCtx {
  readonly deps: SweepDeps;
  readonly root: string;
  readonly dry: boolean;
  readonly cwds: ReadonlyArray<string>;
  readonly inFlight: ReadonlySet<string>;
  readonly say: (line: string) => void;
}

function realpathOr(p: string): string {
  try {
    return NodeFS.realpathSync(p);
  } catch {
    return p;
  }
}

function localDate(iso: string): string {
  const d = new Date(Date.parse(iso));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function inFlightKey(primary: string, branch: string): string {
  return `${primary}\0${branch}`;
}

function loadInFlightBranches(root: string): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const jobs of openJobsByRepo(root).values()) {
    for (const j of jobs) keys.add(inFlightKey(realpathOr(j.primary), j.branch));
  }
  return keys;
}

async function fetchBranchPrs(
  run: SweepDeps["run"],
  slug: string,
  branches: ReadonlyArray<string>,
): Promise<Map<string, BranchPr | "none" | null>> {
  const results = new Map<string, BranchPr | "none" | null>();
  let next = 0;
  const workerCount = Math.min(PR_FETCH_CONCURRENCY, branches.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (next < branches.length) {
        const br = branches[next++]!;
        results.set(br, await branchPr(run, slug, br));
      }
    }),
  );
  return results;
}

async function sweepClone(ctx: CloneCtx, clone: ShippingPrimary): Promise<void> {
  const { deps, say } = ctx;
  const { run } = deps;
  const { primary, slug } = clone;
  // With no network and no write: a repo whose default branch (as last fetched) no longer declares
  // its ship is left alone, unread past this.
  if (!(await declNamesRepo(run, primary, "refs/remotes/origin/HEAD"))) return;
  const head = await gitOut(run, primary, [
    "symbolic-ref",
    "-q",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  if (!head) {
    say(
      `KEPT repo=${slug} reason=no_origin_head (run: git -C ${primary} remote set-head origin -a)`,
    );
    return;
  }
  const base = head.replace(/^origin\//, "");
  const where = await branchWorktrees(run, primary);
  if (!ctx.dry) {
    await gitNet(run, primary, ["fetch", "-q", "--prune", "origin"]);
    // Read at the sha just fetched: a repo whose default branch no longer declares its ship is left alone.
    const def = await originDefault(run, primary);
    if (!def || !(await declNamesRepo(run, primary, def.sha))) return;
  }

  const refs =
    (await gitOut(run, primary, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"])) ??
    "";
  const candidates = refs.split("\n").filter((br) => {
    if (!br || br === base || br === "main" || br === "master") return false;
    const wt = where.get(br)?.path ?? "";
    if (wt && realpathOr(wt) === primary) return false;
    return !ctx.inFlight.has(inFlightKey(primary, br));
  });
  const prs = await fetchBranchPrs(run, slug, candidates);
  const nowS = Math.floor(Date.parse(deps.clock.now()) / 1000);
  for (const br of candidates) {
    const entry = where.get(br);
    const wt = entry?.path ?? "";
    const pr = prs.get(br) ?? null;
    if (pr === null) continue; // GitHub did not answer: no PR is not known
    const tip = (await gitOut(run, primary, ["rev-parse", `refs/heads/${br}`])) ?? "";
    let verdict: BranchVerdict = "held";
    let prn: string;
    let state: string;
    let prHead: string;
    const verdictOf = () =>
      branchVerdict({
        run,
        primary,
        branch: br,
        tip,
        base: `refs/remotes/origin/${base}`,
        worktree: wt,
        nowS,
      });
    if (pr === "none") {
      verdict = await verdictOf();
      if (verdict !== "held" && verdict !== "copied" && verdict !== "stale") continue;
      prn = "none";
      state = "NONE";
      prHead = "";
    } else if (pr.state === "MERGED" || pr.state === "CLOSED") {
      prn = `#${pr.number}`;
      state = pr.state;
      prHead = pr.head;
      const haveHead =
        prHead !== "" &&
        (await git(run, primary, ["cat-file", "-e", `${prHead}^{commit}`])).exitCode === 0;
      if (!(tip === prHead || (haveHead && (await isAncestor(run, primary, tip, prHead))))) {
        verdict = await verdictOf();
        // Held but fresh: a lane may have reused the name since the merge.
        if (verdict === "fresh") {
          say(`KEPT repo=${slug} branch=${br} pr=${prn} state=${state} reason=moved_recently`);
          continue;
        }
        if (verdict === "live") {
          say(`KEPT repo=${slug} branch=${br} pr=${prn} state=${state} reason=commits_not_in_pr`);
          continue;
        }
      }
    } else {
      continue;
    }
    const tag = `repo=${slug} branch=${br} pr=${prn}`;
    if (wt) {
      // The deployed source build can be idle while its launcher still needs it.
      if (installedCurrent(wt)) {
        say(`KEPT ${tag} worktree=${wt} reason=installed_current`);
        continue;
      }
      // A directory that is gone holds nothing: the removal below reports it.
      const files = NodeFS.existsSync(wt) ? (await worktreeWork(run, wt)).length : 0;
      if (files > 0) {
        say(`KEPT ${tag} state=${state} worktree=${wt} reason=uncommitted files=${files}`);
        continue;
      }
      if (entry?.locked) {
        say(`KEPT ${tag} worktree=${wt} reason=locked`);
        continue;
      }
      if (inUse(wt, ctx.cwds)) {
        say(`KEPT ${tag} worktree=${wt} reason=in_use`);
        continue;
      }
    }
    const archiving = verdict === "stale" || verdict === "copied";
    if (ctx.dry) {
      say(
        archiving
          ? `WOULD_ARCHIVE ${tag} state=${state} worktree=${wt || "none"} why=${verdict}`
          : `WOULD_SWEEP ${tag} state=${state} worktree=${wt || "none"}`,
      );
      continue;
    }
    if (loadInFlightBranches(ctx.root).has(inFlightKey(primary, br))) continue;
    if (wt && !(await removeCleanWorktree(run, primary, wt))) {
      say(`KEPT ${tag} worktree=${wt} reason=worktree_remove_failed`);
      continue;
    }
    if (archiving) {
      // Archived, never lost: the ref must not exist yet (an empty old value).
      const archive = `refs/archive/${localDate(deps.clock.now())}/${br}`;
      if ((await git(run, primary, ["update-ref", archive, tip, ""])).exitCode !== 0) {
        say(`KEPT ${tag} reason=archive_failed ref=${archive}`);
        continue;
      }
      if (!(await dropBranch(run, primary, br, tip))) {
        say(`KEPT ${tag} reason=branch_delete_failed`);
        continue;
      }
      say(`ARCHIVED ${tag} state=${state} worktree=${wt || "none"} why=${verdict} ref=${archive}`);
      continue;
    }
    if (!(await dropBranch(run, primary, br, tip))) {
      say(`KEPT ${tag} reason=branch_delete_failed`);
      continue;
    }
    say(
      `SWEPT ${tag} state=${state} worktree=${wt || "none"} remote=${await dropRemote(deps, primary, br, prHead)}`,
    );
  }
  if (!ctx.dry) await git(run, primary, ["worktree", "prune"]);
}

/**
 * The remote branch goes only while it still points at the PR's head: one push with that head as
 * the lease, so a push by anyone in between keeps the branch. The read after it only names what
 * is left.
 */
async function dropRemote(
  deps: SweepDeps,
  primary: string,
  br: string,
  prHead: string,
): Promise<string> {
  if (!/^[0-9a-f]{40}$/.test(prHead)) return "left";
  const ref = `refs/heads/${br}`;
  const del = await gitNet(deps.run, primary, [
    "push",
    "-q",
    `--force-with-lease=${ref}:${prHead}`,
    "origin",
    `:${ref}`,
  ]);
  if (del.exitCode === 0) return "deleted";
  const ls = await gitNet(deps.run, primary, ["ls-remote", "--heads", "origin", ref]);
  if (ls.exitCode !== 0) return "unknown";
  return ls.stdout.trim() ? "left" : "gone";
}

/** 0 swept (or nothing to sweep); 1 refused, in one `ship-queue:` line, or no owner. */
export async function runSweepSubcommand(
  root: string,
  args: ReadonlyArray<string>,
  io: SubcommandIo,
  deps: SweepDeps,
  options?: SweepOptions,
): Promise<number> {
  const refuse = (why: string) => {
    io.stderr(`ship-queue: ${why}\n`);
    return 1;
  };
  if (args[0] === "-h" || args[0] === "--help") {
    io.stdout(SWEEP_USAGE);
    return 0;
  }
  const owner = await resolveSweepOwner(deps.run, io.env, io.cwd, (line) => io.stderr(`${line}\n`));
  if (!owner) {
    io.stderr(`${OWNER_FATAL}\n`);
    return 1;
  }
  const rest = [...args];
  const dry = rest[0] === "--dry-run";
  if (dry) rest.shift();
  const scope: SweepScope = {
    owner,
    exemptRepos: options?.exemptRepos ?? loadHostConfig().exemptRepos,
  };
  const primaries = await shippingPrimaries(deps.run, root, scope);
  let only: string | null = null;
  if (rest[0]) {
    const dir = NodePath.resolve(io.cwd, rest[0]);
    const found = NodeFS.existsSync(dir) ? await primaryOf(deps.run, dir) : null;
    only = found ? realpathOr(found) : null;
    if (!only || !primaries.some((p) => p.primary === only)) {
      return refuse(`${rest[0]} does not ship through this queue, so the queue does not sweep it.`);
    }
  }
  NodeFS.mkdirSync(root, { recursive: true });
  const sources = options?.inUseSources ?? defaultInUseSources(io.env);
  // A process's working directory is what keeps its worktree: with no way to read it, nothing goes.
  if (!(await canReadProcesses(deps.run, sources.procRoot))) {
    return refuse(
      "this host has no /proc and no lsof: no process's working directory can be read, so nothing is swept",
    );
  }
  const cwds = await processCwds(deps.run, sources);
  if (cwds === null) return refuse("cannot read what the processes work in: nothing is swept");
  const logPath = NodePath.join(root, "sweep.log");
  const say = (line: string) => {
    io.stdout(`${line}\n`);
    NodeFS.appendFileSync(logPath, `${deps.clock.now()} ${line}\n`);
  };
  const inFlight = loadInFlightBranches(root);
  for (const clone of primaries) {
    if (only && clone.primary !== only) continue;
    await sweepClone({ deps, root, dry, cwds, inFlight, say }, clone);
  }
  return 0;
}
