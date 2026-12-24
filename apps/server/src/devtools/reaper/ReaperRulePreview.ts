import type {
  ReaperRulePreview,
  ReaperRuleProposal,
  ReaperRuleProposalView,
} from "@t3tools/contracts/reaperProposals";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { ReaperPolicyRule } from "../ReaperPolicyToml.ts";
import { gitCheckoutAt, type GitTracksFiles } from "../ReaperRulePathChecks.ts";
import type { StorageManifest } from "../StorageManifest.ts";
import { sweepApprovedPolicy } from "./ReaperEphemeralSweep.ts";
import { manifestHistoryRoots, PathGuard } from "./ReaperPathGuard.ts";
import { scanProcessPathsCached, trustedScan, type ProcPathScan } from "./ReaperProcPaths.ts";

const DAY_MS = 86_400_000;
const PREVIEW_TTL_MS = 60_000;
const PREVIEW_CONCURRENCY = 6;

/** What the sweep would remove for `rule` right now, with the same guards a real pass uses. */
async function previewRule(
  rule: Omit<ReaperPolicyRule, "enabled">,
  input: {
    readonly scan: ProcPathScan | null;
    readonly guard?: PathGuard;
    readonly historyRoots: ReadonlyArray<string>;
    readonly uid: number;
    readonly nowMs: number;
    readonly homeDir: string;
    readonly tracksFiles: GitTracksFiles;
  },
): Promise<ReaperRulePreview> {
  const totals = await sweepApprovedPolicy(
    [{ ...rule, enabled: true }],
    {
      uid: input.uid,
      nowMs: input.nowMs,
      guard: input.guard ?? new PathGuard([...(input.scan?.paths ?? []), ...input.historyRoots]),
      dryRun: true,
      log: () => undefined,
      homeDir: input.homeDir,
      historyRoots: input.historyRoots,
    },
    input.tracksFiles,
  );
  const ageDays = (mtimeMs: number | undefined) =>
    mtimeMs === undefined ? null : Math.round(((input.nowMs - mtimeMs) / DAY_MS) * 10) / 10;
  return {
    entries: totals.removed,
    bytes: totals.bytes,
    oldestAgeDays: ageDays(totals.oldestMtimeMs),
    newestAgeDays: ageDays(totals.newestMtimeMs),
    gitAncestor: gitCheckoutAt(rule.path) !== null,
    liveProcessCheck: trustedScan(input.scan),
  };
}

export function createProposalPreviewCache(options: {
  readonly uid: number;
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly tracksFiles: GitTracksFiles;
  readonly readManifest: Effect.Effect<StorageManifest>;
}) {
  const previews = new Map<
    string,
    { readonly atMs: number; readonly preview: ReaperRulePreview | null }
  >();
  const keyFor = (p: ReaperRuleProposal) => `${p.id}\0${p.path}\0${p.maxAgeDays}\0${p.keepLatest}`;

  const attach = Effect.fn("ReaperProposals.preview")(function* (
    proposals: ReadonlyArray<ReaperRuleProposal>,
  ): Effect.fn.Return<ReadonlyArray<ReaperRuleProposalView>> {
    const nowMs = yield* Clock.currentTimeMillis;
    for (const [key, cached] of previews) {
      if (nowMs - cached.atMs >= PREVIEW_TTL_MS) previews.delete(key);
    }
    const stale = proposals.filter((p) => !previews.has(keyFor(p)));
    if (stale.length > 0) {
      const m = yield* options.readManifest;
      const [historyRoots, scan] = yield* Effect.promise(() =>
        Promise.all([
          manifestHistoryRoots(m),
          scanProcessPathsCached({ uid: options.uid, platform: options.platform }),
        ]),
      );
      const guard = new PathGuard([...(scan?.paths ?? []), ...historyRoots]);
      const computed = yield* Effect.forEach(
        stale,
        (proposal) =>
          Effect.promise(() =>
            previewRule(proposal, {
              scan,
              guard,
              historyRoots,
              uid: options.uid,
              nowMs,
              homeDir: options.homeDir,
              tracksFiles: options.tracksFiles,
            }).catch(() => null),
          ).pipe(Effect.map((preview) => ({ key: keyFor(proposal), preview }))),
        { concurrency: PREVIEW_CONCURRENCY },
      );
      for (const item of computed) {
        previews.set(item.key, { atMs: nowMs, preview: item.preview });
      }
    }
    return proposals.map((proposal) => ({
      ...proposal,
      preview: previews.get(keyFor(proposal))?.preview ?? null,
    }));
  });

  return {
    attach,
    invalidate: (id: string) => {
      const prefix = `${id}\0`;
      for (const key of previews.keys()) {
        if (key.startsWith(prefix)) previews.delete(key);
      }
    },
  };
}
