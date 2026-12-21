import { describe, expect, it } from "vite-plus/test";

import {
  collectLineageMrpTargetLayers,
  extractThreadMrpTargets,
  MAX_LINEAGE_DEPTH,
  mrpParentThreadId,
  mrpTargetLayersEqual,
  partitionThreadRuns,
  pickPreferredMatchedRun,
  resolveThreadMatchedRuns,
  type MrpThreadNodeLike,
} from "./mrpThreadScope";
import type { MrpRunSummary } from "./mrpTypes";

function makeRun(overrides: Partial<MrpRunSummary>): MrpRunSummary {
  return {
    runId: "run-1",
    name: "run-1",
    group: "proj",
    status: "idle",
    updatedAtMs: 1_000,
    sizeBytes: 100,
    latestStep: 10,
    latestMetrics: { loss: 2.0 },
    totalSteps: 100,
    inWorkspace: true,
    ...overrides,
  };
}

describe("mrpThreadScope", () => {
  it("extracts run hints newest-first beyond the inline MAX_TARGETS=3 cap and ignores bare verbs", () => {
    const turnItems = [
      { type: "command_execution", input: "mrp train --output-dir /runs/old-1" },
      { type: "command_execution", input: "mrp train --output-dir /runs/old-2" },
      { type: "command_execution", input: "mrp train --output-dir /runs/old-3" },
      { type: "command_execution", input: "mrp watch-metrics" },
      {
        type: "command_execution",
        input: "python3 ngpt_hb.py --local-dir /data/live-runs/ngpt-s0",
      },
    ];
    const targets = extractThreadMrpTargets(turnItems);
    expect(targets.map((t) => t.runHint)).toEqual([
      "/data/live-runs/ngpt-s0",
      "/runs/old-3",
      "/runs/old-2",
      "/runs/old-1",
    ]);
  });

  it("prefers forkedFrom run threadId over lineage.parentThreadId", () => {
    expect(
      mrpParentThreadId({
        forkedFrom: { type: "run", threadId: "fork-parent" },
        lineage: { parentThreadId: "lineage-parent" },
      }),
    ).toBe("fork-parent");
    expect(
      mrpParentThreadId({
        forkedFrom: { type: "message" },
        lineage: { parentThreadId: "lineage-parent" },
      }),
    ).toBe("lineage-parent");
  });

  it("stops at the first layer with targets and obeys cycles and depth bounds", () => {
    const visited: Array<string> = [];
    const nodes: Record<string, MrpThreadNodeLike> = {
      child: {
        id: "child",
        parentThreadId: "parent",
        turnItems: [{ type: "command_execution", input: "ls -la" }],
      },
      parent: {
        id: "parent",
        parentThreadId: "grand",
        turnItems: [
          { type: "command_execution", input: "mrp train --output-dir /runs/parent-run" },
        ],
      },
      grand: {
        id: "grand",
        parentThreadId: "child",
        turnItems: [{ type: "command_execution", input: "mrp train --output-dir /runs/grand-run" }],
      },
    };
    const layers = collectLineageMrpTargetLayers("child", (id) => {
      visited.push(id);
      return nodes[id] ?? null;
    });
    expect(layers.map((l) => ({ id: l.threadId, inherited: l.inherited }))).toEqual([
      { id: "parent", inherited: true },
    ]);
    // Stops immediately at parent without subscribing to grand.
    expect(visited).toEqual(["child", "parent"]);
    expect(mrpTargetLayersEqual(layers, [...layers])).toBe(true);

    const cycleNodes: Record<string, MrpThreadNodeLike> = {
      a: { id: "a", parentThreadId: "b", turnItems: [] },
      b: { id: "b", parentThreadId: "a", turnItems: [] },
    };
    expect(collectLineageMrpTargetLayers("a", (id) => cycleNodes[id] ?? null)).toEqual([]);

    const chain = (id: string): MrpThreadNodeLike => {
      const idx = Number(id.slice(1));
      return {
        id,
        parentThreadId: `t${idx + 1}`,
        turnItems:
          idx === MAX_LINEAGE_DEPTH + 2
            ? [{ type: "command_execution", input: "mrp train --output-dir /runs/too-deep" }]
            : [],
      };
    };
    expect(collectLineageMrpTargetLayers("t0", chain)).toEqual([]);
  });

  it("excludes unrelated live runs, prefers self layer over parent, and marks all unmatched runs when scoped", () => {
    const otherLive = makeRun({
      runId: "domstep-id",
      name: "domstep-lw-v5-s0",
      status: "live",
      updatedAtMs: 9_000,
    });
    const selfStopped = makeRun({
      runId: "ngpt-id",
      name: "nanogpt-pr438-s0",
      status: "idle",
      updatedAtMs: 5_000,
    });
    const parentLive = makeRun({
      runId: "parent-id",
      name: "parent-run",
      status: "live",
      updatedAtMs: 8_000,
    });

    const runs = [otherLive, parentLive, selfStopped];
    const selfWins = resolveThreadMatchedRuns(runs, [
      {
        threadId: "child",
        inherited: false,
        targets: [{ verb: "train", runHint: "nanogpt-pr438-s0", cardHint: null }],
      },
      {
        threadId: "parent",
        inherited: true,
        targets: [{ verb: "train", runHint: "parent-run", cardHint: null }],
      },
    ]);
    expect(selfWins.inherited).toBe(false);
    expect(pickPreferredMatchedRun(selfWins.matchedRuns)?.runId).toBe("ngpt-id");

    const { orderedRuns, otherRunIds } = partitionThreadRuns(runs, selfWins.matchedRuns, true);
    expect(orderedRuns.map((r) => r.runId)).toEqual(["ngpt-id", "domstep-id", "parent-id"]);
    expect([...otherRunIds]).toEqual(["domstep-id", "parent-id"]);

    const emptyScoped = partitionThreadRuns(runs, [], true);
    expect([...emptyScoped.otherRunIds]).toEqual(["domstep-id", "parent-id", "ngpt-id"]);
    const emptyUnscoped = partitionThreadRuns(runs, [], false);
    expect([...emptyUnscoped.otherRunIds]).toEqual([]);
  });
});
