/**
 * A branch with commits off its PR, or none: held (the base holds its tip), copied (same patches
 * on the base, or a remote branch holds it and it has no worktree), fresh (either, moved within a
 * day), stale (unmoved a week while the base gained 100 commits), live (anything else).
 */
import { git, gitOut, isAncestor } from "./gitQueries.ts";
import type { ProcessRunner } from "./types.ts";

/** A day; not a setting. */
export const SWEEP_FRESH_S = 86_400;
/** A week, with the next; not settings. */
export const SWEEP_STALE_S = 604_800;
export const SWEEP_STALE_COMMITS = 100;

export type BranchVerdict = "held" | "copied" | "fresh" | "stale" | "live";

export interface VerdictInput {
  readonly run: ProcessRunner;
  readonly primary: string;
  readonly branch: string;
  readonly tip: string;
  /** The default branch's remote ref, e.g. `refs/remotes/origin/main`. */
  readonly base: string;
  /** The branch's worktree, "" when it has none. */
  readonly worktree: string;
  /** Now, in epoch seconds. */
  readonly nowS: number;
}

function reflogEpoch(out: string | null): number | null {
  if (!out) return null;
  const at = out.lastIndexOf("@{");
  const value = at >= 0 ? out.slice(at + 2).replace(/\}$/, "") : "";
  return /^\d+$/.test(value) ? Number(value) : null;
}

/**
 * When a branch last moved, in epoch seconds: the newest entry of its own reflog and of its
 * worktree's HEAD reflog (`worktree add` of an existing branch and `checkout -B` onto the same
 * commit write only the second). Null when no reflog says.
 */
export async function branchMovedAt(
  run: ProcessRunner,
  primary: string,
  branch: string,
  worktree: string,
): Promise<number | null> {
  const fmt = ["reflog", "show", "--date=unix", "-n1", "--format=%gd"];
  const own = reflogEpoch(await gitOut(run, primary, [...fmt, `refs/heads/${branch}`]));
  const wt = worktree ? reflogEpoch(await gitOut(run, worktree, [...fmt, "HEAD"])) : null;
  if (own === null) return wt;
  if (wt === null) return own;
  return Math.max(own, wt);
}

/** Moved within a day, or no reflog to say otherwise: a lane may have just cut it or reused its name. */
async function branchFresh(input: VerdictInput): Promise<boolean> {
  const t = await branchMovedAt(input.run, input.primary, input.branch, input.worktree);
  return t === null || input.nowS - t < SWEEP_FRESH_S;
}

export async function branchVerdict(input: VerdictInput): Promise<BranchVerdict> {
  const { run, primary, tip, base, worktree } = input;
  if (await isAncestor(run, primary, tip, base)) {
    return (await branchFresh(input)) ? "fresh" : "held";
  }
  let moved = await branchMovedAt(run, primary, input.branch, worktree);
  if (moved === null) {
    const ct = await gitOut(run, primary, ["log", "-1", "--format=%ct", tip]);
    moved = ct && /^\d+$/.test(ct) ? Number(ct) : null;
  }
  if (moved !== null && input.nowS - moved >= SWEEP_STALE_S) {
    const count = await gitOut(run, primary, ["rev-list", "--count", `--since=${moved}`, base]);
    const n = count && /^\d+$/.test(count) ? Number(count) : 0;
    if (n >= SWEEP_STALE_COMMITS) return "stale";
  }
  let onRemote = false;
  if (!worktree) {
    const holders = await gitOut(run, primary, [
      "for-each-ref",
      "--contains",
      tip,
      "--count=1",
      "--format=x",
      "refs/remotes/origin/",
    ]);
    onRemote = Boolean(holders);
  }
  let samePatches = false;
  if (!onRemote) {
    const cherry = await git(run, primary, ["cherry", base, tip]);
    samePatches = cherry.exitCode === 0 && !/^\+/m.test(cherry.stdout);
  }
  if (onRemote || samePatches) return (await branchFresh(input)) ? "fresh" : "copied";
  return "live";
}
