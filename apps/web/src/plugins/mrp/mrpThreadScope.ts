/** Thread- and parent-lineage scoping helpers for MRP runs. */
import {
  findMrpTargets,
  matchRunForHint,
  mrpTargetKey,
  type MrpTimelineTarget,
} from "./mrpTimelineCommand";
import type { MrpRunSummary } from "./mrpTypes";

export const MAX_LINEAGE_DEPTH = 1;
const MAX_SCANNED_ITEMS = 400;
const MAX_THREAD_TARGETS = 24;

export interface MrpThreadTurnItemLike {
  readonly type: string;
  readonly input?: unknown;
}

export interface MrpThreadParentLike {
  readonly forkedFrom?: { readonly type: string; readonly threadId?: string } | null | undefined;
  readonly lineage: { readonly parentThreadId: string | null };
}

export interface MrpThreadNodeLike {
  readonly id: string;
  readonly parentThreadId: string | null;
  readonly turnItems: ReadonlyArray<MrpThreadTurnItemLike>;
}

export interface MrpThreadTargetLayer {
  readonly threadId: string;
  readonly inherited: boolean;
  readonly targets: ReadonlyArray<MrpTimelineTarget>;
}

export interface MrpMatchedRunsResult {
  readonly matchedRuns: ReadonlyArray<MrpRunSummary>;
  readonly inherited: boolean;
}

/** Resolves the owning parent thread for forks, side chats, and subagents. */
export function mrpParentThreadId(thread: MrpThreadParentLike): string | null {
  return thread.forkedFrom?.type === "run" && typeof thread.forkedFrom.threadId === "string"
    ? thread.forkedFrom.threadId
    : thread.lineage.parentThreadId;
}

/**
 * Extracts run-hinted MRP targets from a thread's command history, newest-first.
 * Unlike the inline timeline widget helper, this scans past MAX_TARGETS=3 so
 * long training threads do not lose their launched run behind earlier commands.
 */
export function extractThreadMrpTargets(
  turnItems: ReadonlyArray<MrpThreadTurnItemLike>,
): ReadonlyArray<MrpTimelineTarget> {
  const seen = new Set<string>();
  const out: Array<MrpTimelineTarget> = [];
  let scanned = 0;
  for (let i = turnItems.length - 1; i >= 0 && scanned < MAX_SCANNED_ITEMS; i -= 1) {
    const item = turnItems[i];
    if (!item || item.type !== "command_execution" || typeof item.input !== "string") continue;
    scanned += 1;
    for (const target of findMrpTargets(item.input)) {
      if (target.runHint === null) continue;
      const key = mrpTargetKey(target);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(target);
      if (out.length >= MAX_THREAD_TARGETS) return out;
    }
  }
  return out;
}

/**
 * Walks `self -> parent -> grandparent...` with cycle detection and bounded depth.
 * Stops at the first layer that yields targets so nearer threads never trigger
 * unnecessary detail subscriptions or scans on farther ancestors.
 */
export function collectLineageMrpTargetLayers(
  startThreadId: string,
  readNode: (threadId: string) => MrpThreadNodeLike | null,
): ReadonlyArray<MrpThreadTargetLayer> {
  const visited = new Set<string>();
  let currentId: string | null = startThreadId;
  for (let depth = 0; depth <= MAX_LINEAGE_DEPTH && currentId !== null; depth += 1) {
    if (visited.has(currentId)) break;
    visited.add(currentId);
    const node = readNode(currentId);
    if (node === null) break;
    const targets = extractThreadMrpTargets(node.turnItems);
    if (targets.length > 0) {
      return [{ threadId: node.id, inherited: depth > 0, targets }];
    }
    currentId = node.parentThreadId;
  }
  return [];
}

export function mrpTargetLayersEqual(
  a: ReadonlyArray<MrpThreadTargetLayer>,
  b: ReadonlyArray<MrpThreadTargetLayer>,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const la = a[i]!;
    const lb = b[i]!;
    if (
      la.threadId !== lb.threadId ||
      la.inherited !== lb.inherited ||
      la.targets.length !== lb.targets.length
    ) {
      return false;
    }
    for (let j = 0; j < la.targets.length; j += 1) {
      if (mrpTargetKey(la.targets[j]!) !== mrpTargetKey(lb.targets[j]!)) return false;
    }
  }
  return true;
}

/** Matches runs against the resolved lineage layer in priority order. */
export function resolveThreadMatchedRuns(
  runs: ReadonlyArray<MrpRunSummary>,
  layers: ReadonlyArray<MrpThreadTargetLayer>,
): MrpMatchedRunsResult {
  for (const layer of layers) {
    const seenIds = new Set<string>();
    const matched: Array<MrpRunSummary> = [];
    for (const target of layer.targets) {
      const hit = matchRunForHint(runs, target.runHint);
      if (hit === null || seenIds.has(hit.runId)) continue;
      seenIds.add(hit.runId);
      matched.push(hit);
    }
    if (matched.length > 0) {
      return { matchedRuns: matched, inherited: layer.inherited };
    }
  }
  return { matchedRuns: [], inherited: false };
}

export function pickPreferredMatchedRun(
  matchedRuns: ReadonlyArray<MrpRunSummary>,
): MrpRunSummary | null {
  return matchedRuns.find((r) => r.status === "live") ?? matchedRuns[0] ?? null;
}

export function partitionThreadRuns(
  runs: ReadonlyArray<MrpRunSummary>,
  matchedRuns: ReadonlyArray<MrpRunSummary>,
  scoped: boolean,
): {
  readonly orderedRuns: ReadonlyArray<MrpRunSummary>;
  readonly otherRunIds: ReadonlySet<string>;
} {
  if (!scoped) {
    return { orderedRuns: runs, otherRunIds: new Set() };
  }
  if (matchedRuns.length === 0) {
    return { orderedRuns: runs, otherRunIds: new Set(runs.map((r) => r.runId)) };
  }
  const matchedIds = new Set(matchedRuns.map((r) => r.runId));
  const other = runs.filter((r) => !matchedIds.has(r.runId));
  return {
    orderedRuns: [...matchedRuns, ...other],
    otherRunIds: new Set(other.map((r) => r.runId)),
  };
}
