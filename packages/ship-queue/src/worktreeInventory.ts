// @effect-diagnostics nodeBuiltinImport:off - A clone's worktrees as the idle sweep reads them: which branch each holds, whether it holds work, and its removal.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { git, gitOut } from "./gitQueries.ts";
import type { ProcessRunner } from "./types.ts";

export interface BranchWorktree {
  readonly path: string;
  readonly locked: boolean;
}

/** The worktree each local branch is checked out in; detached worktrees hold no branch. */
export async function branchWorktrees(
  run: ProcessRunner,
  primary: string,
): Promise<Map<string, BranchWorktree>> {
  const out = (await gitOut(run, primary, ["worktree", "list", "--porcelain"])) ?? "";
  const map = new Map<string, BranchWorktree>();
  let path = "";
  let branch = "";
  let locked = false;
  const flush = () => {
    if (branch) map.set(branch, { path, locked });
    branch = "";
  };
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      path = line.slice("worktree ".length);
      locked = false;
    } else if (line.startsWith("branch refs/heads/")) {
      branch = line.slice("branch refs/heads/".length);
    } else if (line === "locked" || line.startsWith("locked ")) {
      locked = true;
    } else if (line === "") {
      flush();
    }
  }
  flush();
  return map;
}

/**
 * The files that make a worktree hold work, in git's porcelain form: tracked changes and untracked
 * files (an ignored file is never work). A worktree git cannot read is not proven clean, and
 * another worktree of the repo checked out below this one holds that checkout's record: each is
 * one line too.
 */
export async function worktreeWork(run: ProcessRunner, wt: string): Promise<string[]> {
  const status = await git(run, wt, ["status", "--porcelain", "--untracked-files=all"]);
  if (status.exitCode !== 0) return [`?? (git status failed in ${wt})`];
  const lines = status.stdout.split("\n").filter(Boolean);
  const top = await gitOut(run, wt, ["rev-parse", "--path-format=absolute", "--show-toplevel"]);
  if (!top) return lines;
  const list = (await gitOut(run, wt, ["worktree", "list", "--porcelain"])) ?? "";
  for (const line of list.split("\n")) {
    const prefix = `worktree ${top}/`;
    if (line.startsWith(prefix)) {
      lines.push(`?? ${line.slice(prefix.length)}/ (a worktree checked out below this one)`);
    }
  }
  return lines;
}

/** An installed source build stays: its parent's `current` link resolves into this worktree. */
export function installedCurrent(wt: string): boolean {
  let deployed: string;
  try {
    deployed = NodeFS.realpathSync(NodePath.join(NodePath.dirname(wt), "current"));
  } catch {
    return false;
  }
  return deployed === wt || deployed.startsWith(`${wt}/`);
}

function realpathOrNull(p: string): string | null {
  try {
    return NodeFS.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Removes a worktree already proven to hold no work. git's own remove can stop on a nested `.git`
 * (one in node_modules) after it unlinked the worktree's pointer; only then does a recursive
 * delete finish the directory. A refusal that keeps `.git` (a locked worktree) leaves it intact.
 */
export async function removeCleanWorktree(
  run: ProcessRunner,
  primary: string,
  wt: string,
): Promise<boolean> {
  if (!primary || !wt) return false;
  try {
    if (NodeFS.lstatSync(wt).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const main = realpathOrNull(primary);
  const want = realpathOrNull(wt);
  if (!main || !want || want === "/" || want === main) return false;
  const pointer = NodePath.join(want, ".git");
  try {
    const st = NodeFS.lstatSync(pointer);
    if (!st.isFile()) return false;
  } catch {
    return false;
  }
  await git(run, main, ["worktree", "remove", "--force", want]);
  const pointerGone = () => {
    try {
      NodeFS.lstatSync(pointer);
      return false;
    } catch {
      return true;
    }
  };
  if (NodeFS.existsSync(want) && pointerGone()) {
    NodeFS.rmSync(want, { recursive: true, force: true });
  }
  if (NodeFS.existsSync(want)) return false;
  await git(run, main, ["worktree", "prune"]);
  return true;
}

/** Deletes a branch only while it is still at `tip` (a commit since keeps it), with its config. */
export async function dropBranch(
  run: ProcessRunner,
  primary: string,
  branch: string,
  tip: string,
): Promise<boolean> {
  const del = await git(run, primary, ["update-ref", "-d", `refs/heads/${branch}`, tip]);
  if (del.exitCode !== 0) return false;
  await git(run, primary, ["config", "--remove-section", `branch.${branch}`]);
  return true;
}
