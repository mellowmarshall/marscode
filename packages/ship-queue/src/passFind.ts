// The lookup: the record that lets a stage of a tree be skipped, from the store, then after one pull.
import {
  judgeRecordHost,
  loadPassHosts,
  passPull,
  passStoreDir,
  type PassHosts,
} from "./passHosts.ts";
import { findMatchingPassRecord } from "./passRecord.ts";
import { passGitOf, type PassRepo } from "./passRepo.ts";
import {
  passClean,
  passContext,
  passReadStages,
  passStageCommand,
  passTreeKey,
} from "./passTree.ts";
import type { PassContext, PassStageName } from "./passTypes.ts";

export type PassFound =
  | { readonly ok: true; readonly host: string; readonly time: string }
  | { readonly ok: false; readonly why: string };

/**
 * The record that lets STAGE of REV be skipped, or the reason there is none. A miss in the store
 * pulls every CI host's outbox once, then looks again.
 */
export async function passFind(
  ctx: PassContext,
  repo: PassRepo,
  stage: PassStageName,
  rev: string,
  bodyFile: string | undefined,
  hosts: PassHosts = loadPassHosts(ctx),
): Promise<PassFound> {
  const g = passGitOf(ctx);
  const { decl } = repo;
  const key = await passTreeKey(g, repo.wt, rev, decl.passExcludes);
  if (!key) return { ok: false, why: `cannot read the file tree of ${rev}` };
  const context = await passContext(g, {
    primary: repo.primary,
    stepsSha: repo.stepsSha,
    baseSha: repo.baseSha,
    decl,
    stage,
    bodyFile,
  });
  if (!context) return { ok: false, why: "cannot read the base's step scripts or the PR body" };
  let why = "";
  for (const attempt of ["store", "pulled"] as const) {
    for (const from of passReadStages(decl, stage)) {
      const found = findMatchingPassRecord(
        passStoreDir(ctx.root),
        {
          repo: decl.repo,
          stage: from,
          tree: key,
          command: passStageCommand(decl, from),
          context,
          excludes: decl.passExcludes,
        },
        ctx.pass.nowEpochSec(),
      );
      if (!found.ok) {
        why ||= found.reason;
        continue;
      }
      const refused = judgeRecordHost(hosts, decl, found.record.host, found.record.tools);
      if (!refused) return { ok: true, host: found.record.host, time: found.record.time };
      return { ok: false, why: refused };
    }
    if (attempt === "store") {
      why = "";
      await passPull(ctx, hosts).catch(() => 0);
    }
  }
  return { ok: false, why: why || "no record of this tree" };
}

/**
 * Before a stage: true when it is skipped. The line goes to SAY (`pass-record STAGE: reused
 * (HOST, TIME)`, or `none (WHY)`).
 */
export async function passReuse(
  ctx: PassContext,
  say: (line: string) => void,
  repo: PassRepo,
  stage: PassStageName,
  rev: string,
  bodyFile: string | undefined,
): Promise<boolean> {
  if (!repo.decl.passStages.includes(stage)) return false;
  if (!(await passClean(passGitOf(ctx), repo.wt, repo.decl.passExcludes))) {
    say(`pass-record ${stage}: none (the checkout has uncommitted files)`);
    return false;
  }
  const found = await passFind(ctx, repo, stage, rev, bodyFile);
  if (found.ok) {
    say(`pass-record ${stage}: reused (${found.host}, ${found.time})`);
    return true;
  }
  say(`pass-record ${stage}: none (${found.why})`);
  return false;
}
