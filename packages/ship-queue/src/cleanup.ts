// oxlint-disable effecttsgo/node-builtin-import -- After a merge: the remote branch, the local branch, and the worktree go; work the lane kept never does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { makeTreeWritableSync } from "./fsPerm.ts";
import { git, isAncestor, probeRemoteBranch, revParse, worktreeChanges } from "./gitQueries.ts";
import { forgetPushes } from "./rebaseEngine.ts";
import type { JobRecord, ProcessRunner } from "./types.ts";

export interface CleanupResult {
  /** Marker lines, in order; the last is always `CLEANED`. */
  readonly markers: ReadonlyArray<string>;
  readonly log: ReadonlyArray<string>;
  /** Remote branch cleanup did not finish: with `remote-verified` local state stays; caller emits `REMOTE_BRANCH_LEFT` without failing the merged job. */
  readonly remoteLeft: boolean;
}

/**
 * Removes the merged job's remote branch, worktree, and local branch; LEFT_DIRTY and LEFT_AHEAD
 * keep both. With `ship_cleanup=remote-verified` a remote branch still there leaves worktree/local
 * branch intact and returns `remoteLeft: true`; without it, local cleanup still runs and the caller
 * logs a `REMOTE_BRANCH_LEFT` warning without failing the merged job.
 */
export async function cleanupMergedJob(
  run: ProcessRunner,
  root: string,
  job: JobRecord,
  pushedTip: string,
  cleanupWords: ReadonlyArray<string> = [],
): Promise<CleanupResult> {
  const markers: string[] = [];
  const log: string[] = [];
  const { worktree: wt, branch: br, primary } = job;
  if (NodePath.resolve(primary) === NodePath.resolve(wt)) {
    return {
      markers: [
        `CLEANED worktree=${wt} branch=${br} worktree_state=refused branch_state=kept remote_state=kept`,
      ],
      log: [`refusing to clean the primary checkout ${wt}`],
      remoteLeft: false,
    };
  }

  let remoteState: "gone" | "deleted" | "left" | "kept-ahead" | "unverified" = "gone";
  const initialProbe = await probeRemoteBranch(run, primary, job.remote, br);
  if (initialProbe.status === "error") {
    log.push(`cannot verify remote branch ${job.remote}/${br}: ${initialProbe.stderr}`);
    remoteState = "unverified";
  } else if (initialProbe.status === "present") {
    if (!/^[0-9a-f]{40}$/.test(pushedTip)) {
      log.push(`cannot verify pushed tip for ${job.remote}/${br}; refusing remote delete`);
      remoteState = "unverified";
    } else if (initialProbe.sha !== pushedTip) {
      log.push(
        `remote branch ${job.remote}/${br} moved (${initialProbe.sha.slice(0, 12)} != ${pushedTip.slice(0, 12)}); keeping`,
      );
      remoteState = "kept-ahead";
    } else {
      const ref = `refs/heads/${br}`;
      const del = await git(run, primary, [
        "push",
        "-q",
        `--force-with-lease=${ref}:${pushedTip}`,
        job.remote,
        `:${ref}`,
      ]);
      if (del.exitCode !== 0 && del.stderr.trim()) log.push(del.stderr.trim());
      const afterProbe = await probeRemoteBranch(run, primary, job.remote, br);
      if (afterProbe.status === "absent") {
        remoteState = "deleted";
      } else if (afterProbe.status === "present") {
        if (afterProbe.sha !== pushedTip) {
          log.push(
            `remote branch ${job.remote}/${br} moved during cleanup (${afterProbe.sha.slice(0, 12)}); keeping`,
          );
          remoteState = "kept-ahead";
        } else {
          remoteState = "left";
        }
      } else {
        log.push(`cannot verify remote branch ${job.remote}/${br}: ${afterProbe.stderr}`);
        remoteState = "unverified";
      }
    }
  }
  const remoteNotGone = remoteState === "left" || remoteState === "unverified";
  if (cleanupWords.includes("remote-verified")) {
    if (remoteNotGone || remoteState === "kept-ahead") {
      log.push(`${job.remote} still has or could not verify ${br} (remote_state=${remoteState})`);
      return { markers, log, remoteLeft: true };
    }
    markers.push(`REMOTE_DELETED ${br}`);
  } else if (remoteState === "deleted") {
    markers.push(`REMOTE_DELETED ${br}`);
  }

  let worktreeState = "removed";
  let branchState = "deleted";
  const localTip = await revParse(run, primary, `refs/heads/${br}`);
  if (localTip && !(await isAncestor(run, primary, localTip, pushedTip))) {
    worktreeState = "kept-ahead";
    branchState = "kept";
    markers.push(
      `LEFT_AHEAD worktree=${wt} branch=${br} (commits made after the push; never removed, the lane decides)`,
    );
  } else if (NodeFS.existsSync(wt)) {
    const dirty = await worktreeChanges(run, wt);
    if (dirty.length > 0) {
      worktreeState = "kept-dirty";
      branchState = "kept";
      markers.push(
        `LEFT_DIRTY worktree=${wt} files=${dirty.length} (work not in the commit; never removed, the lane decides)`,
      );
      log.push(...dirty.slice(0, 20));
    } else {
      let removed = await git(run, primary, ["worktree", "remove", wt]);
      if (removed.exitCode !== 0 && /permission denied|eacces|eperm/i.test(removed.stderr)) {
        makeTreeWritableSync(wt);
        removed = await git(run, primary, ["worktree", "remove", wt]);
      }
      if (removed.exitCode !== 0) {
        log.push(removed.stderr.trim());
        worktreeState = "left";
        branchState = "kept";
      }
    }
  } else {
    worktreeState = "gone";
  }

  if (branchState === "deleted") {
    if (localTip) {
      const del = await git(run, primary, ["branch", "-D", br]);
      if (del.exitCode !== 0) {
        log.push(del.stderr.trim());
        branchState = "left";
      }
    } else {
      branchState = "gone";
    }
  }
  forgetPushes(root, job.repo, br);
  await git(run, primary, ["worktree", "prune"]);
  markers.push(
    `CLEANED worktree=${wt} branch=${br} worktree_state=${worktreeState} branch_state=${branchState} remote_state=${remoteState}`,
  );
  return { markers, log, remoteLeft: remoteNotGone };
}
