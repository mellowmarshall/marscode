// oxlint-disable effecttsgo/node-builtin-import -- Real temp-dir tests for MRP run discovery and JSONL tailing.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  createTailState,
  downsamplePoints,
  parseMetricsRow,
  readAppendedRows,
  readMetricsSnapshot,
  watchMetricsFile,
} from "./MrpMetricsTailer.ts";
import {
  clampPollIntervalMs,
  discoverRuns,
  inspectRun,
  resolveMrpRoots,
} from "./MrpRunDiscovery.ts";
import { MRP_RUN_ID_RE, type MrpMetricPoint } from "./MrpTypes.ts";

const cleanupDirs: Array<string> = [];

function mkTempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mrp-tail-"));
  cleanupDirs.push(dir);
  return NodeFS.realpathSync(dir);
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    NodeFS.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

function row(step: number, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ step, loss: 10 / (step + 1), lr: 0.001, ...extra })}\n`;
}

function makeRun(dir: string, lines: string): string {
  NodeFS.mkdirSync(dir, { recursive: true });
  const metricsPath = NodePath.join(dir, "metrics.jsonl");
  NodeFS.writeFileSync(metricsPath, lines);
  return metricsPath;
}

describe("parseMetricsRow", () => {
  it("extracts step, global_step, index fallback, and only finite numeric metrics", () => {
    expect(parseMetricsRow('{"step":7,"loss":1.5,"tag":"x","bad":null}', 0)).toEqual({
      step: 7,
      metrics: { loss: 1.5 },
    });
    expect(parseMetricsRow('{"global_step":12,"ce":2}', 0)).toEqual({
      step: 12,
      metrics: { ce: 2 },
    });
    expect(parseMetricsRow('{"loss":3}', 4)).toEqual({ step: 4, metrics: { loss: 3 } });
    expect(parseMetricsRow('{"loss":', 0)).toBeNull();
    expect(parseMetricsRow("[1,2]", 0)).toBeNull();
    expect(parseMetricsRow("", 0)).toBeNull();
  });
});

describe("readAppendedRows", () => {
  it("tails appended rows, holds a partial trailing line, and skips malformed lines", async () => {
    const dir = mkTempDir();
    const metricsPath = makeRun(dir, row(0) + row(1) + row(2) + '{"step":3,"lo');
    const state = createTailState();

    const first = await readAppendedRows(metricsPath, state);
    expect(first.reset).toBe(false);
    expect(first.points.map((p) => p.step)).toEqual([0, 1, 2]);
    const partialStart = (row(0) + row(1) + row(2)).length;
    expect(state.offset).toBe(partialStart);

    NodeFS.appendFileSync(metricsPath, 'ss":0.5}\nnot json at all\n' + row(4));
    const second = await readAppendedRows(metricsPath, state);
    expect(second.points).toEqual([
      { step: 3, metrics: { loss: 0.5 } },
      { step: 4, metrics: { loss: 2, lr: 0.001 } },
    ]);

    const third = await readAppendedRows(metricsPath, state);
    expect(third.points).toEqual([]);

    // A row without `step` reuses the last seen step instead of falling back to a low index (m1).
    NodeFS.appendFileSync(metricsPath, '{"eval_loss":0.42}\n');
    const fourth = await readAppendedRows(metricsPath, state);
    expect(fourth.points).toEqual([{ step: 4, metrics: { eval_loss: 0.42 } }]);
  });

  it("detects truncation and file replacement and restarts from the beginning", async () => {
    const dir = mkTempDir();
    const metricsPath = makeRun(dir, row(0) + row(1) + row(2));
    const state = createTailState();
    expect((await readAppendedRows(metricsPath, state)).points).toHaveLength(3);

    NodeFS.writeFileSync(metricsPath, row(100));
    const truncated = await readAppendedRows(metricsPath, state);
    expect(truncated.reset).toBe(true);
    expect(truncated.points.map((p) => p.step)).toEqual([100]);

    const replacement = NodePath.join(dir, "metrics.jsonl.tmp");
    NodeFS.writeFileSync(replacement, row(200) + row(201) + row(202) + row(203));
    NodeFS.renameSync(replacement, metricsPath);
    const replaced = await readAppendedRows(metricsPath, state);
    expect(replaced.reset).toBe(true);
    expect(replaced.points.map((p) => p.step)).toEqual([200, 201, 202, 203]);

    NodeFS.rmSync(metricsPath);
    expect((await readAppendedRows(metricsPath, state)).missing).toBe(true);
  });

  it("detects an in-place rewrite that keeps the inode and grows the file", async () => {
    const dir = mkTempDir();
    const metricsPath = makeRun(dir, row(0) + row(1));
    const state = createTailState();
    expect((await readAppendedRows(metricsPath, state)).points).toHaveLength(2);
    const ino = NodeFS.statSync(metricsPath).ino;

    NodeFS.writeFileSync(metricsPath, row(10, { loss: 7 }) + row(11) + row(12));
    expect(NodeFS.statSync(metricsPath).ino).toBe(ino);
    const rewritten = await readAppendedRows(metricsPath, state);
    expect(rewritten.reset).toBe(true);
    expect(rewritten.points.map((p) => p.step)).toEqual([10, 11, 12]);

    NodeFS.appendFileSync(metricsPath, row(13));
    const appended = await readAppendedRows(metricsPath, state);
    expect(appended.reset).toBe(false);
    expect(appended.points.map((p) => p.step)).toEqual([13]);
  });
});

describe("downsamplePoints", () => {
  it("bounds >2000 rows, keeps endpoints, and preserves a spike", async () => {
    const dir = mkTempDir();
    let lines = "";
    for (let i = 0; i < 2600; i += 1) {
      lines += row(i, i === 1234 ? { loss: 999 } : {});
    }
    const metricsPath = makeRun(dir, lines);
    const snap = await readMetricsSnapshot(metricsPath, 1500);
    expect(snap.totalRows).toBe(2600);
    expect(snap.downsampled).toBe(true);
    expect(snap.points.length).toBeLessThanOrEqual(1500);
    expect(snap.points[0]!.step).toBe(0);
    expect(snap.points[snap.points.length - 1]!.step).toBe(2599);
    expect(snap.points.some((p) => p.metrics.loss === 999)).toBe(true);
    const steps = snap.points.map((p) => p.step);
    expect(steps).toEqual(steps.toSorted((a, b) => a - b));
    expect(snap.metricKeys).toEqual(["loss", "lr"]);
  });

  it("returns small series unchanged", () => {
    const pts: Array<MrpMetricPoint> = [{ step: 0, metrics: { loss: 1 } }];
    expect(downsamplePoints(pts, 1500)).toBe(pts);
  });
});

function activeResourceCount(kind: string): number {
  return process.getActiveResourcesInfo().filter((name) => name === kind).length;
}

describe("watchMetricsFile", () => {
  it("fires on append and releases its poll timer on abort", async () => {
    const dir = mkTempDir();
    const metricsPath = makeRun(dir, row(0));
    const timersBefore = activeResourceCount("Timeout");
    const controller = new AbortController();
    await new Promise<void>((resolve) => {
      watchMetricsFile(metricsPath, {
        pollIntervalMs: 60_000,
        signal: controller.signal,
        onChange: resolve,
      });
      expect(activeResourceCount("Timeout")).toBe(timersBefore + 1);
      NodeFS.appendFileSync(metricsPath, row(1));
    });
    controller.abort();
    expect(activeResourceCount("Timeout")).toBeLessThanOrEqual(timersBefore);
  });

  it("falls back to the poll timer when no file event arrives", async () => {
    const dir = mkTempDir();
    const metricsPath = makeRun(dir, row(0));
    const controller = new AbortController();
    let calls = 0;
    await new Promise<void>((resolve) => {
      watchMetricsFile(metricsPath, {
        pollIntervalMs: 40,
        signal: controller.signal,
        onChange: () => {
          calls += 1;
          if (calls === 2) resolve();
        },
      });
    });
    controller.abort();
    expect(calls).toBe(2);
  });

  it("does nothing for an already-aborted signal", () => {
    const dir = mkTempDir();
    const metricsPath = makeRun(dir, row(0));
    const timersBefore = activeResourceCount("Timeout");
    const controller = new AbortController();
    controller.abort();
    watchMetricsFile(metricsPath, {
      pollIntervalMs: 40,
      signal: controller.signal,
      onChange: () => {},
    });
    expect(activeResourceCount("Timeout")).toBe(timersBefore);
  });
});

describe("MRP run discovery", () => {
  it("finds runs at depth 0..3, ignores deeper, missing, relative, and non-directory roots", async () => {
    const root = mkTempDir();
    makeRun(NodePath.join(root, "run-a"), row(0));
    makeRun(NodePath.join(root, "proj", "runs", "run-b"), row(0));
    makeRun(NodePath.join(root, "proj", "run-c"), row(0));
    makeRun(NodePath.join(root, "x", "y", "z", "too-deep"), row(0));
    makeRun(NodePath.join(root, "runs", "runs", "runs", "runs", "runs", "too-deep-runs"), row(0));
    makeRun(NodePath.join(root, ".hidden", "run-h"), row(0));
    const direct = makeRun(NodePath.join(mkTempDir(), "direct-run"), row(0));
    const fileRoot = NodePath.join(root, "not-a-dir.txt");
    NodeFS.writeFileSync(fileRoot, "x");

    const { configuredRoots, envRoots } = resolveMrpRoots(
      { runRoots: [root, "relative/path", "  ", "/", NodePath.join(root, "missing"), fileRoot] },
      { MRP_RUNS_ROOT: [NodePath.dirname(direct), "rel"].join(NodePath.delimiter) },
    );
    expect(configuredRoots).toEqual([root, NodePath.join(root, "missing"), fileRoot]);
    expect(envRoots).toEqual([NodePath.dirname(direct)]);

    const runs = await discoverRuns([...configuredRoots, ...envRoots]);
    const names = runs.map((r) => r.name).toSorted();
    expect(names).toEqual(["direct-run", "run-a", "run-b", "run-c"]);
    const runB = runs.find((r) => r.name === "run-b")!;
    expect(runB.group).toBe("proj");
    for (const run of runs) expect(MRP_RUN_ID_RE.test(run.runId)).toBe(true);

    const again = await discoverRuns([...configuredRoots, ...envRoots]);
    expect(again.map((r) => r.runId)).toEqual(runs.map((r) => r.runId));

    const directRoot = await discoverRuns([NodePath.dirname(direct)]);
    expect(directRoot).toHaveLength(1);
    expect(directRoot[0]!.metricsPath).toBe(direct);
  });

  it("never follows symlinked directories or symlinked metrics files out of the root", async () => {
    const root = mkTempDir();
    const outside = mkTempDir();
    makeRun(NodePath.join(outside, "secret-run"), row(0));
    NodeFS.symlinkSync(NodePath.join(outside, "secret-run"), NodePath.join(root, "linked-run"));
    NodeFS.symlinkSync(outside, NodePath.join(root, "linked-root"));
    NodeFS.mkdirSync(NodePath.join(root, "fake-run"));
    NodeFS.symlinkSync(
      NodePath.join(outside, "secret-run", "metrics.jsonl"),
      NodePath.join(root, "fake-run", "metrics.jsonl"),
    );
    makeRun(NodePath.join(root, "real-run"), row(0));

    const runs = await discoverRuns([root]);
    expect(runs.map((r) => r.name)).toEqual(["real-run"]);
    for (const run of runs) expect(run.metricsPath.startsWith(`${root}/`)).toBe(true);
  });

  it("derives live, idle, and completed status from mtime and sidecar files", async () => {
    const root = mkTempDir();
    const liveDir = NodePath.join(root, "live");
    makeRun(liveDir, row(0) + row(1, { system_vram_gb: 12.5, note: "x" }));
    const idleDir = NodePath.join(root, "idle");
    const idlePath = makeRun(idleDir, row(0));
    const old = 1_577_836_800;
    NodeFS.utimesSync(idlePath, old, old);
    const doneDir = NodePath.join(root, "done");
    makeRun(doneDir, row(0));
    NodeFS.writeFileSync(
      NodePath.join(doneDir, "monitor_state.json"),
      JSON.stringify({ status: "completed" }),
    );
    const manifestDir = NodePath.join(root, "manifest");
    const manifestPath = makeRun(manifestDir, row(0) + row(9));
    NodeFS.utimesSync(manifestPath, old, old);
    NodeFS.writeFileSync(
      NodePath.join(manifestDir, "run_manifest.json"),
      JSON.stringify({ total_steps: 10 }),
    );

    const byName = new Map(
      (await discoverRuns([root])).map((entry) => [entry.name, entry] as const),
    );
    const live = await inspectRun(byName.get("live")!);
    expect(live?.status).toBe("live");
    expect(live?.latestStep).toBe(1);
    expect(live?.latestMetrics).toEqual({ loss: 5, lr: 0.001, system_vram_gb: 12.5 });
    expect((await inspectRun(byName.get("idle")!))?.status).toBe("idle");
    expect((await inspectRun(byName.get("done")!))?.status).toBe("completed");
    const manifest = await inspectRun(byName.get("manifest")!);
    expect(manifest?.status).toBe("completed");
    expect(manifest?.totalSteps).toBe(10);
  });

  it("finds <project>/runs/<experiment>/<variant> runs and skips bulky non-run dirs", async () => {
    const root = mkTempDir();
    makeRun(NodePath.join(root, "proj", "runs", "exp_v2", "variant_a"), row(0));
    makeRun(NodePath.join(root, "proj", "runs", "exp_v2", "variant_b"), row(0));
    for (const skipped of ["datasets", "cache", "venv", "archive", "evals"]) {
      makeRun(NodePath.join(root, "proj", skipped, "hidden-run"), row(0));
      makeRun(NodePath.join(root, skipped, "hidden-run"), row(0));
    }

    const runs = await discoverRuns([root]);
    expect(runs.map((r) => [r.group, r.name])).toEqual([
      ["proj/exp_v2", "variant_a"],
      ["proj/exp_v2", "variant_b"],
    ]);
  });

  it("tags companion repo roots as in-workspace by path segment", async () => {
    const base = mkTempDir();
    const workspace = NodePath.join(base, "src", "ml-repo");
    NodeFS.mkdirSync(workspace, { recursive: true });
    const companion = NodePath.join(base, "storage", "ml-repo");
    makeRun(NodePath.join(companion, "proj", "runs", "exp_v2", "variant_a"), row(0));
    const unrelated = NodePath.join(base, "storage", "other-repo");
    makeRun(NodePath.join(unrelated, "runs", "run-x"), row(0));
    const projectWorkspace = NodePath.join(base, "src", "ml-repo", "projects", "lm");
    NodeFS.mkdirSync(projectWorkspace, { recursive: true });
    const nested = NodePath.join(workspace, "runs");
    makeRun(NodePath.join(nested, "run-inner"), row(0));

    const byName = async (ws: string, roots: ReadonlyArray<string>) =>
      new Map((await discoverRuns(roots, ws)).map((r) => [r.name, r.inWorkspace] as const));
    const fromRepo = await byName(workspace, [companion, unrelated, nested]);
    expect(fromRepo.get("variant_a")).toBe(true);
    expect(fromRepo.get("run-x")).toBeUndefined();
    expect(fromRepo.get("run-inner")).toBe(true);
    const fromProject = await byName(projectWorkspace, [companion, unrelated]);
    expect(fromProject.get("variant_a")).toBe(true);
    expect(fromProject.get("run-x")).toBeUndefined();
  });

  it("falls back to run-card and row step totals and tops up custom latest metrics", async () => {
    const root = mkTempDir();
    const cardDir = NodePath.join(root, "card-total");
    makeRun(cardDir, row(0));
    NodeFS.writeFileSync(
      NodePath.join(cardDir, "run_manifest.json"),
      JSON.stringify({ cards: { run: { max_steps: 5000 } } }),
    );
    const rowDir = NodePath.join(root, "row-total");
    makeRun(
      rowDir,
      `${JSON.stringify({ step: 3, max_steps: 800, fwd_loss: 0.4, rollout_loss: 0.9, eta_s: 12, contrast_k: 2, epoch: 1 })}\n`,
    );
    const zeroDir = NodePath.join(root, "zero-total");
    makeRun(zeroDir, `${JSON.stringify({ step: 3, max_steps: 0, loss: 1 })}\n`);

    const byName = new Map((await discoverRuns([root])).map((e) => [e.name, e] as const));
    expect((await inspectRun(byName.get("card-total")!))?.totalSteps).toBe(5000);
    const fromRow = await inspectRun(byName.get("row-total")!);
    expect(fromRow?.totalSteps).toBe(800);
    expect(fromRow?.latestMetrics).toEqual({
      fwd_loss: 0.4,
      rollout_loss: 0.9,
      epoch: 1,
      contrast_k: 2,
    });
    expect((await inspectRun(byName.get("zero-total")!))?.totalSteps).toBeNull();
  });

  it("clamps the poll interval", () => {
    expect(clampPollIntervalMs(10)).toBe(250);
    expect(clampPollIntervalMs(1_000_000)).toBe(30_000);
    expect(clampPollIntervalMs(Number.NaN)).toBe(1000);
    expect(clampPollIntervalMs(1500)).toBe(1500);
  });
});
