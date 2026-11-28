// @effect-diagnostics nodeBuiltinImport:off - A completed delegated review of this repo's worktree, found in the server's Review Stats records (review-stats.jsonl), so a submit needs no --review-thread flag for it.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { parseJsonlRecords } from "@t3tools/playbook/statsParse";
import { defaultReviewStatsJsonlPath } from "@t3tools/playbook/statsStore";

import { lookupReviewThread, type ThreadReview } from "./reviewLogSources.ts";

/** How much of the file's end a lookup reads: the newest records, never the whole history. */
export const REVIEW_STATS_TAIL_BYTES = 4 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;

/**
 * The file's lines, newest first, from its last TAIL bytes only (records are appended in time
 * order). A line cut by the bound is dropped.
 */
export function* tailLines(path: string, tailBytes = REVIEW_STATS_TAIL_BYTES): Generator<string> {
  let fd: number;
  try {
    fd = NodeFS.openSync(path, "r");
  } catch {
    return;
  }
  try {
    const size = NodeFS.fstatSync(fd).size;
    const stop = Math.max(0, size - tailBytes);
    let pos = size;
    let carry = Buffer.alloc(0);
    while (pos > stop) {
      const len = Math.min(CHUNK_BYTES, pos - stop);
      pos -= len;
      const chunk = Buffer.alloc(len);
      NodeFS.readSync(fd, chunk, 0, len, pos);
      let buf = Buffer.concat([chunk, carry]);
      let nl = buf.lastIndexOf(10);
      while (nl >= 0) {
        const line = buf
          .subarray(nl + 1)
          .toString("utf8")
          .trim();
        if (line) yield line;
        buf = buf.subarray(0, nl);
        nl = buf.lastIndexOf(10);
      }
      carry = buf;
    }
    // The file's first line is whole only when the read reached the start.
    if (stop === 0 && carry.length > 0) {
      const line = carry.toString("utf8").trim();
      if (line) yield line;
    }
  } finally {
    NodeFS.closeSync(fd);
  }
}

function samePath(a: string, b: string): boolean {
  if (!a || !b) return false;
  const real = (p: string) => {
    try {
      return NodeFS.realpathSync(p);
    } catch {
      return NodePath.resolve(p);
    }
  };
  return real(a) === real(b);
}

/**
 * The newest Review Stats record of this repo's worktree (same repo, same worktree path, and the
 * same branch when the record names one) that names a review thread, verified in T3's state as
 * `--review-thread` is: completed, with output, not the submitter's own. Null when none qualifies.
 */
export function reviewStatsThread(input: {
  /** The job's `owner/name`. */
  readonly repo: string;
  readonly worktree: string;
  readonly branch: string;
  readonly submitterThread?: string | undefined;
  readonly t3Home?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): ThreadReview | null {
  if (!input.repo || !input.worktree) return null;
  const slug = input.repo.toLowerCase();
  const name = slug.split("/").at(-1) ?? slug;
  const own = input.submitterThread?.trim() ?? "";
  const path = defaultReviewStatsJsonlPath(input.env ?? process.env);
  for (const line of tailLines(path)) {
    const record = parseJsonlRecords(line)[0];
    if (!record?.reviewThreadId || record.reviewThreadId === own) continue;
    const repo = record.repo.toLowerCase();
    if (repo !== slug && repo !== name) continue;
    if (!samePath(record.worktree, input.worktree)) continue;
    if (record.branch && record.branch !== input.branch) continue;
    const found = lookupReviewThread(record.reviewThreadId, input.t3Home);
    if (found.ok && found.value.threadId !== own) return found.value;
  }
  return null;
}
