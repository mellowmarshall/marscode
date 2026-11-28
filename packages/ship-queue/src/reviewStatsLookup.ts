// @effect-diagnostics nodeBuiltinImport:off - A completed delegated review of this branch or worktree, found in the server's Review Stats records (review-stats.jsonl), so a submit needs no --review-thread flag for it.
import * as NodeFS from "node:fs";

import { parseJsonlRecords } from "@t3tools/playbook/statsParse";
import { defaultReviewStatsJsonlPath } from "@t3tools/playbook/statsStore";

import { lookupReviewThread, type ThreadReview } from "./reviewLogSources.ts";

/**
 * The newest Review Stats record of BRANCH or WORKTREE that names a review thread, verified in
 * T3's state as `--review-thread` is (completed, with output, not the submitter's own); null
 * when none qualifies.
 */
export function reviewStatsThread(input: {
  readonly branch?: string | undefined;
  readonly worktree?: string | undefined;
  readonly submitterThread?: string | undefined;
  readonly t3Home?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): ThreadReview | null {
  if (!input.branch && !input.worktree) return null;
  let raw: string;
  try {
    raw = NodeFS.readFileSync(defaultReviewStatsJsonlPath(input.env ?? process.env), "utf8");
  } catch {
    return null;
  }
  const own = input.submitterThread?.trim() ?? "";
  const candidates = parseJsonlRecords(raw)
    .filter(
      (r) =>
        r.reviewThreadId &&
        r.reviewThreadId !== own &&
        ((input.worktree && r.worktree === input.worktree) ||
          (input.branch && r.branch === input.branch)),
    )
    .toSorted((a, b) => b.timestamp.localeCompare(a.timestamp));
  for (const record of candidates) {
    const found = lookupReviewThread(record.reviewThreadId, input.t3Home);
    if (found.ok && found.value.threadId !== own) return found.value;
  }
  return null;
}
