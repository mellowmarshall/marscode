// @effect-diagnostics nodeBuiltinImport:off - Revokes active PR guard bundle grants when PRs or ship-queue jobs merge.
import { normalizeRepoSlug } from "@t3tools/guard-protocol/digests";
import type { ActiveGuardBundleGrant } from "@t3tools/guard-protocol/protocol";
import { resolveQueueRoot } from "@t3tools/ship-queue/cli";
import { listJobIds, readJob } from "@t3tools/ship-queue/jobStore";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type * as PullRequestService from "../pullRequest/PullRequestService.ts";
import type { GuardGrantBroker } from "./GuardGrantBroker.ts";

/**
 * Revokes any active bundle grants whose `(repo, branch)` already has a merged `ship-queue` job
 * recorded at or after the grant's `createdAt` (so reusing a branch name later is never revoked by
 * an older historical merge). Runs once on startup without polling.
 */
export async function reconcileMergedShipQueueGrants(
  broker: GuardGrantBroker,
  queueRoot: string = resolveQueueRoot(process.env),
): Promise<number> {
  const active = await broker.listActiveGrants();
  const bundles = active.filter(
    (grant): grant is ActiveGuardBundleGrant => grant.kind === "guard_bundle",
  );
  if (bundles.length === 0) return 0;

  // Map `repo\0branch` -> latest merged timestamp (or Infinity for a live post-merge job with merge_exit=0).
  const latestMergedMs = new Map<string, number>();
  for (const id of listJobIds(queueRoot)) {
    const job = readJob(queueRoot, id);
    if (!job || (job.state !== "done" && job.merge_exit !== 0)) continue;
    const key = `${normalizeRepoSlug(job.repo)}\0${job.branch}`;
    const mergedMs =
      job.state !== "done" && job.merge_exit === 0
        ? Number.POSITIVE_INFINITY
        : Date.parse(job.ended_at ?? job.submitted_at);
    if (!Number.isFinite(mergedMs) && mergedMs !== Number.POSITIVE_INFINITY) continue;
    const prior = latestMergedMs.get(key) ?? Number.NEGATIVE_INFINITY;
    if (mergedMs > prior) latestMergedMs.set(key, mergedMs);
  }

  let revoked = 0;
  const seen = new Set<string>();
  for (const grant of bundles) {
    const key = `${normalizeRepoSlug(grant.repo)}\0${grant.branch}`;
    if (seen.has(key)) continue;
    const mergedMs = latestMergedMs.get(key);
    if (mergedMs === undefined) continue;
    const createdMs = Date.parse(grant.createdAt);
    if (Number.isFinite(createdMs) && mergedMs < createdMs) continue;
    seen.add(key);
    revoked += await broker.invalidateRepoBranch(grant.repo, grant.branch, "pr-merged");
  }
  return revoked;
}

/** Subscribes to linked-PR merges and reconciles already-merged ship-queue jobs against active grants. */
export const startGuardMergeInvalidation = Effect.fn("GuardMergeInvalidator.start")(
  function* (input: {
    readonly broker: GuardGrantBroker;
    readonly pullRequestSvc: Option.Option<PullRequestService.PullRequestService["Service"]>;
    readonly reconcileShipQueue: boolean;
  }) {
    if (Option.isSome(input.pullRequestSvc)) {
      const prSvc = input.pullRequestSvc.value;
      const merges = yield* prSvc.subscribeMerges;
      yield* Effect.forkScoped(
        Stream.runForEach(merges, (merged) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              input.broker.invalidateRepoPr(merged.repository, merged.number, "pr-merged"),
            ).pipe(Effect.ignore);
            const summary = yield* prSvc.summary(merged).pipe(Effect.orElseSucceed(() => null));
            if (summary?.headBranch) {
              yield* Effect.promise(() =>
                input.broker.invalidateRepoBranch(
                  merged.repository,
                  summary.headBranch,
                  "pr-merged",
                ),
              ).pipe(Effect.ignore);
            }
          }),
        ),
      );
    }
    if (input.reconcileShipQueue) {
      yield* Effect.forkScoped(
        Effect.promise(() => reconcileMergedShipQueueGrants(input.broker)).pipe(Effect.ignore),
      );
    }
  },
);
