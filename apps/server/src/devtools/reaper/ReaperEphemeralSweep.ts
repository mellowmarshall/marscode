// oxlint-disable effecttsgo/node-builtin-import -- TTL sweep of StorageManifest ephemeral roots and operator-approved policy paths.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { sweepTimeRuleRefusal } from "../ReaperPolicy.ts";
import type { ReaperPolicyRule } from "../ReaperPolicyToml.ts";
import type { GitTracksFiles } from "../ReaperRulePathChecks.ts";
import type { StorageManifestEntry } from "../StorageManifest.ts";
import { overlapsAny, safeReapRoot } from "./ReaperPathGuard.ts";
import type { SweepContext } from "./ReaperTempSweep.ts";
import { forceRemove, inspectTree, lstatDevice } from "./ReaperTreeOps.ts";

const HOUR_MS = 3_600_000;
const MIN_AGE_HOURS = 1;
const DEFAULT_EPHEMERAL_AGE_HOURS = 24;
const LSTAT_BATCH_SIZE = 64;
const CANDIDATE_CONCURRENCY = 8;

async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runWorker = async () => {
    while (next < items.length) {
      const idx = next;
      next += 1;
      results[idx] = await worker(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker()));
  return results;
}

export interface EphemeralRoot {
  readonly path: string;
  readonly maxAgeHours: number;
  readonly label: string;
}

export interface EphemeralSweepContext extends SweepContext {
  readonly homeDir: string;
  /** Real paths of StorageManifest history roots: never removed from, at any depth. */
  readonly historyRoots: ReadonlyArray<string>;
}

export interface EphemeralSweepTotals {
  removed: number;
  bytes: number;
  /** Modification times of the oldest and newest item removed, for dry-run previews. */
  oldestMtimeMs?: number;
  newestMtimeMs?: number;
}

export function ephemeralRootsFromEntries(
  entries: ReadonlyArray<StorageManifestEntry>,
): EphemeralRoot[] {
  return entries.map((entry) => ({
    path: entry.path,
    maxAgeHours: Math.max(MIN_AGE_HOURS, entry.maxAgeHours ?? DEFAULT_EPHEMERAL_AGE_HOURS),
    label: entry.id,
  }));
}

interface Candidate {
  readonly path: string;
  readonly mtimeMs: number;
  readonly isDir: boolean;
}

async function ownedChildren(root: string, uid: number): Promise<Candidate[]> {
  const names = (await NodeFSP.readdir(root).catch(() => [] as string[]))
    .filter((name) => !name.startsWith("."))
    .toSorted();
  const out: Candidate[] = [];
  for (let offset = 0; offset < names.length; offset += LSTAT_BATCH_SIZE) {
    const slice = names.slice(offset, offset + LSTAT_BATCH_SIZE);
    const stats = await Promise.all(
      slice.map((name) => NodeFSP.lstat(NodePath.join(root, name)).catch(() => null)),
    );
    for (let i = 0; i < slice.length; i += 1) {
      const st = stats[i];
      if (st === null || st === undefined || st.uid !== uid || st.isSymbolicLink()) continue;
      out.push({
        path: NodePath.join(root, slice[i]!),
        mtimeMs: st.mtimeMs,
        isDir: st.isDirectory(),
      });
    }
  }
  return out;
}

type EvaluatedCandidate =
  | { readonly kind: "skip" }
  | { readonly kind: "git"; readonly candidate: Candidate; readonly reason: string }
  | { readonly kind: "reap"; readonly candidate: Candidate; readonly bytes: number };

async function evaluateCandidate(
  candidate: Candidate,
  root: string,
  rootDev: number | null,
  cutoff: number,
  ctx: EphemeralSweepContext,
): Promise<EvaluatedCandidate> {
  if (candidate.mtimeMs >= cutoff) return { kind: "skip" };
  const real = await NodeFSP.realpath(candidate.path).catch(() => candidate.path);
  if (overlapsAny(real, ctx.historyRoots) || ctx.guard.isProtectedUnder(real, root)) {
    return { kind: "skip" };
  }
  const inspected = await inspectTree(candidate.path, root, {
    cutoffMs: cutoff,
    deviceOf: ctx.deviceOf ?? lstatDevice,
    rootDev,
    computeBytes: true,
  });
  if (inspected.kind === "git") {
    return { kind: "git", candidate, reason: inspected.reason };
  }
  if (inspected.kind !== "ok") return { kind: "skip" };
  if (!ctx.dryRun) {
    const freshSt = await NodeFSP.lstat(candidate.path).catch(() => null);
    if (
      freshSt === null ||
      freshSt.uid !== ctx.uid ||
      freshSt.isSymbolicLink() ||
      freshSt.isDirectory() !== candidate.isDir ||
      freshSt.mtimeMs >= cutoff
    ) {
      return { kind: "skip" };
    }
    if (!(await forceRemove(candidate.path))) return { kind: "skip" };
  }
  return { kind: "reap", candidate, bytes: inspected.bytes };
}

async function applyCandidates(
  candidates: ReadonlyArray<Candidate>,
  root: string,
  cutoff: number,
  ctx: EphemeralSweepContext,
  totals: EphemeralSweepTotals,
  label: string,
): Promise<void> {
  const stale = candidates.filter((candidate) => candidate.mtimeMs < cutoff);
  if (stale.length === 0) return;
  const rootDev = await (ctx.deviceOf ?? lstatDevice)(root);
  const evaluated = await mapWithConcurrency(stale, CANDIDATE_CONCURRENCY, (candidate) =>
    evaluateCandidate(candidate, root, rootDev, cutoff, ctx),
  );
  for (const outcome of evaluated) {
    if (outcome.kind === "git") {
      ctx.log(`  Kept stale ${label} ${outcome.candidate.path}: it holds ${outcome.reason}`);
      continue;
    }
    if (outcome.kind !== "reap") continue;
    totals.removed += 1;
    totals.bytes += outcome.bytes;
    totals.oldestMtimeMs = Math.min(totals.oldestMtimeMs ?? Infinity, outcome.candidate.mtimeMs);
    totals.newestMtimeMs = Math.max(totals.newestMtimeMs ?? -Infinity, outcome.candidate.mtimeMs);
    ctx.log(
      `  ${ctx.dryRun ? "Would remove" : "Removed"} stale ${label} ${outcome.candidate.path}`,
    );
  }
}

/** Stale children of each ephemeral root; a root that is or holds a history root is skipped whole. */
export async function sweepEphemeralRoots(
  roots: ReadonlyArray<EphemeralRoot>,
  ctx: EphemeralSweepContext,
): Promise<EphemeralSweepTotals> {
  const totals: EphemeralSweepTotals = { removed: 0, bytes: 0 };
  for (const root of roots) {
    const safe = await safeReapRoot(root.path, ctx.homeDir);
    if (safe === null || overlapsAny(safe, ctx.historyRoots)) continue;
    const cutoff = ctx.nowMs - root.maxAgeHours * HOUR_MS;
    const candidates = (await ownedChildren(safe, ctx.uid)).filter((candidate) => {
      const base = NodePath.basename(candidate.path);
      return !base.endsWith(".lock") && !base.endsWith(".pid");
    });
    await applyCandidates(candidates, safe, cutoff, ctx, totals, root.label);
  }
  if (totals.removed > 0) {
    ctx.log(
      `${ctx.dryRun ? "Would clean" : "Cleaned"} ${totals.removed} stale ephemeral items ` +
        `(${(totals.bytes / 1024 ** 2).toFixed(1)} MB)`,
    );
  }
  return totals;
}

/** Enabled `[[approved]]` rules from ReaperPolicy: stale entries past keepLatest. */
export async function sweepApprovedPolicy(
  rules: ReadonlyArray<ReaperPolicyRule>,
  ctx: EphemeralSweepContext,
  tracksFiles: GitTracksFiles,
): Promise<EphemeralSweepTotals> {
  const totals: EphemeralSweepTotals = { removed: 0, bytes: 0 };
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const safe = await safeReapRoot(rule.path, ctx.homeDir);
    if (safe === null || overlapsAny(safe, ctx.historyRoots)) continue;
    // A parent may have become a repo since the rule was saved, or the rule predates a check.
    const refusal = await sweepTimeRuleRefusal(safe, ctx.homeDir, tracksFiles);
    if (refusal !== null) {
      ctx.log(`Skipped approved rule ${rule.path}: ${refusal}`);
      continue;
    }
    const cutoff = ctx.nowMs - Math.max(1, rule.maxAgeDays) * 24 * HOUR_MS;
    const newestFirst = (await ownedChildren(safe, ctx.uid)).toSorted(
      (a, b) => b.mtimeMs - a.mtimeMs,
    );
    await applyCandidates(
      newestFirst.slice(Math.max(0, rule.keepLatest)),
      safe,
      cutoff,
      ctx,
      totals,
      "approved-policy item",
    );
  }
  return totals;
}
